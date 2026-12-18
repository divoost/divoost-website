// Supabase Edge Function: 숏폼 작업큐 디스패치 (스켈레톤)
// shorts.html 데모의 "영상 생성 요청"을 받아 작업큐에 등록한다.
//   - 렌더 공급자 키 미설정 시 503 held (과금 없이 보류, P3에서 실호출 연결)
//   - 크레딧 부족 402 / 프리미엄 모델 403 held
//   - 등록 성공 시 202 queued + job_id (상태 평은 GET ?job_id=)
// 주의: 작업 저장소는 지금 격리 인스턴스 메모리다.
//   P3/P5에서 DB 영속화(스키마 변경은 마스터 승인 필요) 전까지 재배포·확장 시 작업이 유실된다.

// @ts-ignore Deno
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
// @ts-ignore Deno
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { VIDEO_MODELS, calcChargeCents } from "../_shared/ai-models.ts";
import {
  evaluateShortsDispatch,
  heldHttpStatus,
  JOB_REASON,
  JOB_STATUS,
  validateShortsJobRequest,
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
    return json(202, {
      success: true,
      status: JOB_STATUS.QUEUED,
      job_id: decision.job.id,
      required_cents: requiredCents,
      balance_cents: creditsCents,
      note: "작업큐 등록 완료. 실제 렌더는 공급자 키 확인(P3) 후 연결됩니다.",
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

function json(status: number, obj: unknown) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
