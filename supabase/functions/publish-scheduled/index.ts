// Supabase Edge Function: 예약 발행 크론 워커
// pg_cron이 1분마다 호출. 발행 시각이 지난 pending 예약을 선점→발행→상태/재시도 갱신.
// 무단 호출 방지: x-cron-secret 헤더가 환경변수 CRON_SECRET과 일치해야 함.
// FB/IG는 서버측 URL 기반 발행 지원. TikTok 예약은 청크 업로드 복잡도로 v1 미지원(즉시발행은 클라이언트에서 가능).
// 그 외 채널(tiktok/youtube/threads/x 등)은 P4 held 어댑터 — 가드 정책(requiresApproval)으로 보류만 하고 실발행은 하지 않는다.

// @ts-ignore Deno
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
// @ts-ignore Deno
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { decryptToken } from "../_shared/token-crypto.ts";
import { publishFacebook, publishInstagram, MediaItem, PublishResult } from "../_shared/social-publish.ts";
import { evaluatePublishGuardWithHistory, DEFAULT_CHANNEL_POLICIES } from "../_shared/publish-guard.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// @ts-ignore Deno
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// @ts-ignore Deno
const SUPABASE_SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// @ts-ignore Deno
const TOKEN_ENC_KEY = Deno.env.get("TOKEN_ENC_KEY") || "";
// @ts-ignore Deno
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";

const BATCH = 10;

serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;

  // 호출 인증 (크론 시크릿)
  if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) {
    return json(401, { success: false, error: "unauthorized" });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);
  const nowIso = new Date().toISOString();

  // 발행 대상 조회
  const { data: due, error: dueErr } = await supabase
    .from("scheduled_posts")
    .select("*")
    .eq("status", "pending")
    .lte("scheduled_at", nowIso)
    .order("scheduled_at", { ascending: true })
    .limit(BATCH);

  if (dueErr) return json(500, { success: false, error: dueErr.message });
  if (!due || due.length === 0) return json(200, { success: true, processed: 0 });

  let processed = 0;
  let heldPosts = 0; // 가드 보류로 이번 주기에 미룬 건수(관측용)

  for (const post of due) {
    // 원자적 선점: pending → processing (다른 크론 실행과 중복 방지)
    const { data: claimed } = await supabase
      .from("scheduled_posts")
      .update({ status: "processing", attempts: (post.attempts || 0) + 1 })
      .eq("id", post.id)
      .eq("status", "pending")
      .select("id")
      .single();
    if (!claimed) continue; // 이미 다른 워커가 가져감

    processed++;
    const channels: string[] = Array.isArray(post.channels) ? post.channels : [];
    const media: MediaItem[] = Array.isArray(post.media) ? post.media : [];
    const results: Record<string, any> = {};
    let anyFail = false;
    let blockedHold = false; // 가드 보류(일시적, 재시도 소모 X)

    for (const channel of channels) {
      try {
        // 실발행 어댑터가 준비된 채널(FB/IG)만 구조상 승인 통과.
        // 나머지 채널(신규/미지원)은 미승인 고정 → 정책의 requiresApproval에 의해 보류된다.
        const hasAdapter = channel === "facebook" || channel === "instagram";

        // 계정밴 방지 가드: 승인 큐 → 일일 한도 → 최소 간격 검사 (발행 직전)
        // 발행 이력은 기존 컬럼만 사용(최근 24h 내 published 완료 시각 ≈ updated_at)
        // 이력 조회 실패 시 발행하지 않고 다음 주기로 보류(fail-closed)
        // 신규 채널(tiktok/youtube/threads/x)은 미승인이면 이력 조회 전에 needs_approval로 보류
        const guard = await evaluatePublishGuardWithHistory({
          nowMs: Date.now(),
          approved: hasAdapter, // 승인 큐는 P5. 어댑터 채널만 한도·간격을 실작동, 신규 채널은 미승인 고정
          policy: DEFAULT_CHANNEL_POLICIES[channel],
          loadRecentPublishMs: async () => {
            const since = new Date(Date.now() - DAY_MS).toISOString();
            const { data: hist, error: histErr } = await supabase
              .from("scheduled_posts")
              .select("updated_at")
              .eq("user_id", post.user_id)
              .eq("status", "published")
              .contains("channels", [channel])
              .gte("updated_at", since);
            if (histErr) throw histErr;
            return (hist || [])
              .map((h: any) => new Date(h.updated_at).getTime())
              .filter((n: number) => Number.isFinite(n));
          },
        });
        if (!guard.allowed) {
          results[channel] = {
            ok: false,
            held: true,
            reason: guard.reason,
            retryAfterMs: guard.retryAfterMs,
            message: `발행 보류(${guard.reason}) — 계정 보호를 위해 다음 주기에 재시도`,
          };
          blockedHold = true;
          // 구조화 로그(관측). user_id는 앞 8자만(식별 최소화)
          console.warn(JSON.stringify({
            evt: "publish_guard_hold",
            postId: post.id,
            user: String(post.user_id || "").slice(0, 8),
            channel,
            reason: guard.reason,
            retryAfterMs: guard.retryAfterMs ?? null,
            at: new Date().toISOString(),
          }));
          continue;
        }

        // 방어: 가드를 통과했어도 발행 어댑터가 없는 채널은 발행하지 않고 보류한다.
        // 현재 신규 채널 정책은 requiresApproval:true라 앞 단계에서 보류되지만,
        // 정책이 requiresApproval:false로 바뀐 예외 케이스에서 IG API로 잘못 발행하는 것을 막는다.
        if (!hasAdapter) {
          results[channel] = {
            ok: false,
            held: true,
            reason: "adapter_unavailable",
            message: `${channel} 발행 어댑터는 준비 중입니다 — 채널 연동·승인 완료 후 이용할 수 있습니다`,
          };
          blockedHold = true;
          console.warn(JSON.stringify({
            evt: "publish_guard_hold",
            postId: post.id,
            user: String(post.user_id || "").slice(0, 8),
            channel,
            reason: "adapter_unavailable",
            retryAfterMs: null,
            at: new Date().toISOString(),
          }));
          continue;
        }

        // 해당 채널 계정 로드 + 토큰 복호화
        const { data: acct } = await supabase
          .from("social_accounts")
          .select("account_ref, access_token_enc, token_expires_at")
          .eq("user_id", post.user_id)
          .eq("channel", channel)
          .order("updated_at", { ascending: false })
          .limit(1)
          .single();

        if (!acct) {
          results[channel] = { ok: false, message: `${channel} 연결 계정이 없습니다` };
          anyFail = true;
          continue;
        }
        if (acct.token_expires_at && new Date(acct.token_expires_at).getTime() < Date.now()) {
          results[channel] = { ok: false, message: `${channel} 토큰이 만료되었습니다. 재연결이 필요합니다` };
          anyFail = true;
          continue;
        }

        const token = await decryptToken(acct.access_token_enc, TOKEN_ENC_KEY);
        let r: PublishResult;
        if (channel === "facebook") {
          r = await publishFacebook(acct.account_ref, token, post.content || "", media);
        } else {
          r = await publishInstagram(acct.account_ref, token, post.content || "", media);
        }
        results[channel] = r;
        if (!r.ok) anyFail = true;
      } catch (err: any) {
        results[channel] = { ok: false, message: err.message?.slice(0, 300) || "발행 오류" };
        anyFail = true;
      }
    }

    // 상태 갱신 + 재시도
    if (!anyFail && !blockedHold) {
      await supabase
        .from("scheduled_posts")
        .update({ status: "published", result: results, last_error: null })
        .eq("id", post.id);
    } else if (!anyFail && blockedHold) {
      // 보류만 발생(실발행 실패 없음): 시도 횟수 소모 없이 다음 크론 재시도
      // 선점 시 올린 attempts를 원복한다.
      heldPosts++;
      await supabase
        .from("scheduled_posts")
        .update({ status: "pending", attempts: post.attempts || 0, result: results, last_error: null })
        .eq("id", post.id);
    } else {
      const attempts = (post.attempts || 0) + 1;
      const canRetry = attempts < (post.max_attempts || 3);
      const errMsg = Object.keys(results)
        .filter((c) => results[c] && results[c].ok === false)
        .map((c) => `${c}: ${results[c].message}`)
        .join(" | ");
      await supabase
        .from("scheduled_posts")
        .update({
          status: canRetry ? "pending" : "failed", // pending이면 다음 크론이 재시도
          result: results,
          last_error: errMsg.slice(0, 1000),
        })
        .eq("id", post.id);
    }
  }

  // RED 관측 요약(1줄): 처리/보류 집계
  console.log(JSON.stringify({ evt: "publish_scheduled_summary", processed, held: heldPosts }));
  return json(200, { success: true, processed, held: heldPosts });
});

function json(status: number, obj: any) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
