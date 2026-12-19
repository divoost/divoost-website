// Supabase Edge Function: 숏폼 작업큐 디스패치
// shorts.html 데모의 "영상 생성 요청"을 받아 작업큐에 등록하고, 조건이 갖춰지면 실제 렌더를 백그라운드로 실행한다.
//   - 렌더 공급자 키(REPLICATE_API_KEY/FAL_API_KEY) 미설정 시 503 held (과금 없이 보류)
//   - 키 있음: queued 등록 후 processJob이 비동기로 deduct_credits → 프로바이더 호출 →
//     성공 시 succeeded + output_url, 실패 시 grant_credits 환불 + failed (ai-generate-video와 동일 패턴)
//   - 크레딧 부족 402 / 프리미엄 모델 403 held
//   - 등록 성공 시 202 queued + job_id (상태 평은 GET ?job_id=)
// 주의: 작업 저장소는 지금 격리 인스턴스 메모리다.
//   P3/P5에서 DB 영속화(스키마 변경은 마스터 승인 필요) 전까지 재배포·확장 시 작업이 유실된다.

// @ts-ignore Deno
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
// @ts-ignore Deno
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { VIDEO_MODELS, calcChargeCents, calcCostCents } from "../_shared/ai-models.ts";
import { callReplicate, callFal } from "../_shared/providers.ts";
import { notifyLowBalance } from "../_shared/email.ts";
import {
  evaluateShortsDispatch,
  heldHttpStatus,
  JOB_REASON,
  JOB_STATUS,
  reduceJobEvent,
  validateShortsJobRequest,
  type JobEvent,
  type ShortsJob,
} from "../_shared/shorts-job.ts";

// @ts-ignore Deno
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// @ts-ignore Deno
const SUPABASE_SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// @ts-ignore Deno
const REPLICATE_KEY = Deno.env.get("REPLICATE_API_KEY") || "";
// @ts-ignore Deno
const FAL_KEY = Deno.env.get("FAL_API_KEY") || "";

// 격리 인스턴스 메모리 작업 저장소 (영구 저장 아님 — 위 주석 참조)
const jobStore = new Map<string, ShortsJob>();

serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method === "GET") {
    return handleStatus(req);
  }
  if (req.method !== "POST") {
    return json(405, { success: false, error: "method_not_allowed" });
  }

  try {
    // 인증 (사용자 JWT)
    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.replace("Bearer ", "");
    if (!jwt) return json(401, { success: false, error: "missing_token" });

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);
    const { data: userData, error: userErr } = await supabase.auth.getUser(jwt);
    if (userErr || !userData?.user) return json(401, { success: false, error: "invalid_token" });
    const userId = userData.user.id;

    // 입력 검증 (순수 로직, 400)
    const body = await req.json().catch(() => null);
    const validated = validateShortsJobRequest(body);
    if (!validated.ok) {
      return json(400, { success: false, error: "invalid_request", details: validated.errors });
    }
    const request = validated.value;
    const model = VIDEO_MODELS[request.modelKey];

    // 프리미엄 요금제 확인
    let premiumAllowed = false;
    if (model?.premium) {
      const { data: prof } = await supabase
        .from("profiles").select("current_plan_id").eq("id", userId).single();
      const { data: plan } = await supabase
        .from("plans").select("can_use_premium_models").eq("id", prof?.current_plan_id || "free").single();
      premiumAllowed = Boolean(plan?.can_use_premium_models);
    } else {
      premiumAllowed = true; // 일반 모델은 요금제 무관
    }

    // 보유 크레딧 확인 — 조회 실패는 큐 등록 없이 실패(fail-closed: 묣 과금 방지)
    const { data: balRows, error: balErr } = await supabase
      .from("credit_balances")
      .select("subscription_credits_cents,paid_credits_cents")
      .eq("user_id", userId);
    if (balErr) {
      console.error(JSON.stringify({ evt: "shorts_balance_error", user: userId.slice(0, 8), message: balErr.message }));
      return json(500, { success: false, error: "balance_check_failed" });
    }
    const bal = Array.isArray(balRows) && balRows.length > 0 ? balRows[0] : null;
    const creditsCents = (bal?.subscription_credits_cents || 0) + (bal?.paid_credits_cents || 0);
    const requiredCents = calcChargeCents("video", request.modelKey, request.durationSec);

    // held/queued 판정 (순수 로직)
    const decision = evaluateShortsDispatch({
      request,
      videoKeysAvailable: Boolean(REPLICATE_KEY || FAL_KEY),
      creditsCents,
      requiredCents,
      premiumAllowed,
      nowMs: Date.now(),
    });

    if (decision.status === JOB_STATUS.HELD) {
      // 관측 로그: 보류 사유 집계용. user_id는 앞 8자만(식별 최소화)
      console.warn(JSON.stringify({
        evt: "shorts_dispatch_hold",
        user: userId.slice(0, 8),
        model: request.modelKey,
        reason: decision.reason,
        retryable: decision.retryable,
        at: new Date().toISOString(),
      }));
      return json(heldHttpStatus(decision.reason), {
        success: false,
        status: JOB_STATUS.HELD,
        reason: decision.reason,
        message: decision.message,
        retryable: decision.retryable,
        required_cents: decision.reason === JOB_REASON.INSUFFICIENT_CREDITS ? requiredCents : undefined,
      });
    }

    // queued — 메모리 저장소에 등록 (영속화는 P3/P5, 스키마 변경 시 마스터 승인)
    jobStore.set(decision.job.id, decision.job);
    console.log(JSON.stringify({
      evt: "shorts_dispatch_queued",
      jobId: decision.job.id,
      user: userId.slice(0, 8),
      model: request.modelKey,
      required_cents: requiredCents,
      at: new Date().toISOString(),
    }));
    // 실제 렌더는 백그라운드에서 처리 (응답 반환을 막지 않음)
    void processJob(decision.job.id, {
      id: userId,
      email: userData.user.email || "",
      name: (userData.user.user_metadata as any)?.full_name,
    }, supabase);
    return json(202, {
      success: true,
      status: JOB_STATUS.QUEUED,
      job_id: decision.job.id,
      required_cents: requiredCents,
      balance_cents: creditsCents,
      note: REPLICATE_KEY || FAL_KEY
        ? "작업큐 등록 완료. 렌더를 백그라운드에서 시작합니다. GET ?job_id= 로 상태를 확인하세요."
        : "작업큐 등록 완료. 실제 렌더는 공급자 키 등록 후 연결됩니다.",
    });
  } catch (err: any) {
    console.error(JSON.stringify({ evt: "shorts_dispatch_error", message: err?.message || String(err) }));
    return json(500, { success: false, error: err?.message || "internal_error" });
  }
});

// 작업 상태 평: GET /functions/v1/shorts-dispatch?job_id=...
function handleStatus(req: Request) {
  try {
    const url = new URL(req.url);
    const jobId = url.searchParams.get("job_id") || "";
    const job = jobStore.get(jobId);
    if (!job) {
      return json(404, { success: false, error: "job_not_found", job_id: jobId });
    }
    return json(200, { success: true, job });
  } catch (err: any) {
    console.error(JSON.stringify({ evt: "shorts_status_error", message: err?.message || String(err) }));
    return json(500, { success: false, error: err?.message || "internal_error" });
  }
}

// reduceJobEvent 전이를 적용한다. 허용되지 않는 전이는 구조화 로그 후 false (중복 실행·비정상 상태 차단).
function transitionJob(job: ShortsJob, event: JobEvent, evt: string): boolean {
  const next = reduceJobEvent(job.status, event);
  if (!next) {
    console.error(JSON.stringify({
      evt,
      jobId: job.id,
      from: job.status,
      event,
      at: new Date().toISOString(),
    }));
    return false;
  }
  job.status = next;
  return true;
}

// 작업을 실패 처리한다 (generating → failed). 유효 전이가 아니면 상태 변경 없이 로그만 남긴다.
function failJob(job: ShortsJob, userId: string, errorMessage: string): void {
  transitionJob(job, "fail", "shorts_render_transition_error");
  job.error = errorMessage.slice(0, 500);
  console.error(JSON.stringify({
    evt: "shorts_render_failed",
    jobId: job.id,
    user: userId.slice(0, 8),
    model: job.request.modelKey,
    message: job.error,
    at: new Date().toISOString(),
  }));
}

// queued 작업의 실제 렌더를 처리한다 (POST 응답 반환 후 백그라운드 진행, GET 평으로 상태 추적).
// 과금 패턴은 ai-generate-video와 동일: 선차감(deduct_credits) → 프로바이더 호출 →
// 실패 시 환불(grant_credits). 키 미설정 시 과금 없이 보류 상태를 유지한다(fail-closed).
async function processJob(
  jobId: string,
  user: { id: string; email?: string; name?: string },
  supabase: ReturnType<typeof createClient>
): Promise<void> {
  const job = jobStore.get(jobId);
  if (!job) {
    console.error(JSON.stringify({ evt: "shorts_render_missing_job", jobId, at: new Date().toISOString() }));
    return;
  }

  // 등록 시점 이후 키가 제거된 극단 케이스 방어: 과금 없이 보류(queued) 상태 유지
  if (!REPLICATE_KEY && !FAL_KEY) {
    console.warn(JSON.stringify({ evt: "shorts_render_skipped_no_keys", jobId, at: new Date().toISOString() }));
    return;
  }

  // queued → generating (전이표 기반 — 이미 처리 중인 작업의 중복 실행 차단)
  if (!transitionJob(job, "start", "shorts_render_transition_error")) return;

  const req = job.request;
  const model = VIDEO_MODELS[req.modelKey];
  const chargeCents = calcChargeCents("video", req.modelKey, req.durationSec);
  const costCents = calcCostCents("video", req.modelKey, req.durationSec);

  // 1) 크레딧 선차감 — 차감 자체가 실패하면 과금 없이 작업 실패
  let deductResult: { success: boolean; balance_after_cents?: number } | null = null;
  try {
    const { data, error } = await supabase.rpc("deduct_credits", {
      p_user_id: user.id,
      p_amount_cents: chargeCents,
      p_type: "usage_video",
      p_source: `shorts:${model.provider}:${req.modelKey}`,
      p_description: `숏폼 렌더 (${req.durationSec}s): ${req.title.slice(0, 60)}`,
    });
    if (error) throw new Error(error.message);
    deductResult = data;
  } catch (err: any) {
    failJob(job, user.id, `credit_deduction_failed: ${err?.message || String(err)}`);
    return;
  }
  if (!deductResult?.success) {
    // 선차감 거절(잔액 변동 등) — 환불할 금액이 없으므로 실패 처리만
    failJob(job, user.id, `credit_deduction_rejected: ${JSON.stringify(deductResult)}`);
    return;
  }

  // 2) 사용 로그 등록 (환불·분석 추적용). 로그 실패는 렌더를 막지 않는다.
  let usageLogId: string | undefined;
  try {
    const { data: logRow } = await supabase.from("ai_usage_logs").insert({
      user_id: user.id, type: "video", provider: model.provider, model: req.modelKey,
      prompt: req.script, cost_cents: costCents, charged_cents: chargeCents,
      duration_seconds: req.durationSec, status: "pending",
    }).select("id").single();
    usageLogId = logRow?.id;
  } catch (err: any) {
    console.error(JSON.stringify({ evt: "shorts_usage_log_error", jobId, message: err?.message || String(err) }));
  }

  // 3) 프로바이더 호출 — 실패 시 환불 + 실패 처리 (ai-generate-video와 동일)
  let providerOutputUrl = "";
  try {
    const input = model.buildInput(req.script, { aspect: req.aspect, duration: req.durationSec });
    let raw: any;
    if (model.provider === "replicate") raw = await callReplicate(model.modelId!, input, REPLICATE_KEY);
    else if (model.provider === "fal") raw = await callFal(model.modelId!, input, FAL_KEY);
    else throw new Error("unknown provider");
    providerOutputUrl = model.extractOutput(raw);
    if (!providerOutputUrl) throw new Error("응답에서 URL 추출 실패");
  } catch (err: any) {
    // 실패 환불 — 환불 자체가 실패하면 고객 크레딧 유실이므로 별도 경고 로그
    try {
      const { error: refundErr } = await supabase.rpc("grant_credits", {
        p_user_id: user.id,
        p_amount_cents: chargeCents,
        p_type: "refund",
        p_source: `shorts:${model.provider}:${req.modelKey}:failed`,
        p_description: `숏폼 렌더 실패 환불: ${err?.message?.slice(0, 100)}`,
        p_is_subscription: false,
      });
      if (refundErr) throw new Error(refundErr.message);
    } catch (refundErr: any) {
      console.error(JSON.stringify({
        evt: "shorts_refund_failed",
        jobId,
        user: user.id.slice(0, 8),
        message: refundErr?.message || String(refundErr),
        at: new Date().toISOString(),
      }));
    }
    if (usageLogId) {
      const { error: updErr } = await supabase.from("ai_usage_logs")
        .update({ status: "failed", error_message: err?.message?.slice(0, 500) })
        .eq("id", usageLogId);
      if (updErr) {
        console.error(JSON.stringify({ evt: "shorts_usage_log_update_error", jobId, message: updErr.message }));
      }
    }
    failJob(job, user.id, err?.message || "provider_error");
    return;
  }

  // 4) 결과를 스토리지에 저장 — 업로드 실패 시 프로바이더 원본 URL 그대로 사용 (ai-generate-video와 동일)
  let finalUrl = providerOutputUrl;
  try {
    const vidRes = await fetch(providerOutputUrl);
    const vidBlob = await vidRes.arrayBuffer();
    const fname = `${user.id}/shorts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
    const { error: upErr } = await supabase.storage.from("sns-media").upload(fname, vidBlob, {
      contentType: "video/mp4", upsert: true,
    });
    if (!upErr) {
      const { data: pub } = supabase.storage.from("sns-media").getPublicUrl(fname);
      finalUrl = pub.publicUrl;
    }
  } catch (err: any) {
    console.warn(JSON.stringify({ evt: "shorts_storage_fallback", jobId, message: err?.message || String(err) }));
  }

  if (usageLogId) {
    const { error: updErr } = await supabase.from("ai_usage_logs")
      .update({ status: "success", output_url: finalUrl })
      .eq("id", usageLogId);
    if (updErr) {
      console.error(JSON.stringify({ evt: "shorts_usage_log_update_error", jobId, message: updErr.message }));
    }
  }

  // 5) generating → succeeded + 결과 URL 기록
  if (!transitionJob(job, "succeed", "shorts_render_transition_error")) return;
  job.outputUrl = finalUrl;
  console.log(JSON.stringify({
    evt: "shorts_render_succeeded",
    jobId,
    user: user.id.slice(0, 8),
    model: req.modelKey,
    charged_cents: chargeCents,
    output_url: finalUrl,
    at: new Date().toISOString(),
  }));

  // 잔액 부족 알림 (실패해도 렌더 결과엔 영향 없음 — ai-generate-video와 동일)
  try {
    await notifyLowBalance(supabase, {
      userId: user.id,
      email: user.email || "",
      name: user.name,
      balanceCents: deductResult.balance_after_cents ?? 0,
    });
  } catch (err: any) {
    console.error(JSON.stringify({ evt: "shorts_lowbalance_notify_error", jobId, message: err?.message || String(err) }));
  }
}

function json(status: number, obj: unknown) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
