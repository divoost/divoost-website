// 계정밴 방지 발행 가드 (순수 로직 — DB·네트워크 접근 없음)
// 목적: 다채널 자동 발행 시 플랫폼 스팸 탐지로 계정이 정지되는 것을 막는다.
// 판정만 수행하고 발행은 하지 않는다. publish-scheduled 등 호출부가 이력/정책을 주입한다.
//
// 세 가지를 검사한다:
//   1) 승인 큐  — requiresApproval 채널은 approved=true 여야 통과
//   2) 일일 한도 — 최근 24시간 발행 수가 dailyLimit 미만이어야 통과
//   3) 최소 간격 — 직전 발행과의 간격이 minIntervalMs 이상이어야 통과

const DAY_MS = 24 * 60 * 60 * 1000;

// 차단 사유 코드 (매직스트링 상수화)
export const GUARD_REASON = {
  NEEDS_APPROVAL: "needs_approval",
  DAILY_LIMIT: "daily_limit",
  MIN_INTERVAL: "min_interval",
  UNKNOWN_CHANNEL: "unknown_channel",
} as const;

export type GuardReason = (typeof GUARD_REASON)[keyof typeof GUARD_REASON];

export interface ChannelPolicy {
  dailyLimit: number; // 최근 24시간 최대 발행 수. 음수면 무제한, 0이면 항상 차단
  minIntervalMs: number; // 직전 발행과의 최소 간격(ms). 0 이하면 간격 검사 생략
  requiresApproval: boolean; // true면 사전 승인 필요
}

export interface GuardInput {
  nowMs: number; // 판정 기준 시각(ms epoch)
  recentPublishMs: number[]; // 과거 발행 시각(ms epoch) 목록. 순서 무관
  approved: boolean; // 이 발행이 사전 승인되었는지
  policy: ChannelPolicy | null | undefined; // 채널 정책. 없으면 보수적으로 차단
}

export interface GuardResult {
  allowed: boolean;
  reason?: GuardReason;
  retryAfterMs?: number; // MIN_INTERVAL일 때 다음 시도까지 남은 ms
}

// 채널별 기본 정책 (조정 가능한 보수적 기본값).
// - instagram dailyLimit 25: Meta Content Publishing API의 24시간당 25개 제한 근거.
// - facebook dailyLimit 25: 공식 수치 없음 → IG와 동일한 보수값(임의).
// - minIntervalMs 5분: 공식 수치 없음 → 자동발행 스팸 탐지 회피용 보수값(임의).
// - requiresApproval false: 승인 큐 테이블은 아직 없음(P5). 구조만 연결.
export const DEFAULT_CHANNEL_POLICIES: Record<string, ChannelPolicy> = {
  facebook: { dailyLimit: 25, minIntervalMs: 5 * 60 * 1000, requiresApproval: false },
  instagram: { dailyLimit: 25, minIntervalMs: 5 * 60 * 1000, requiresApproval: false },
};

/**
 * 발행 허용 여부를 판정한다. 부작용 없음.
 * 차단 우선순위: 승인 → 일일 한도 → 최소 간격.
 */
export function evaluatePublishGuard(input: GuardInput): GuardResult {
  const { nowMs, approved, policy } = input;

  // 방어: 정책이 없는(알 수 없는) 채널은 밴 위험이 크므로 차단
  if (!policy) {
    return { allowed: false, reason: GUARD_REASON.UNKNOWN_CHANNEL };
  }

  // 1) 승인 큐
  if (policy.requiresApproval && !approved) {
    return { allowed: false, reason: GUARD_REASON.NEEDS_APPROVAL };
  }

  // 미래 시각은 집계에서 제외 (잘못 주입된 값 방어)
  const past = (input.recentPublishMs || []).filter(
    (t) => Number.isFinite(t) && t <= nowMs,
  );

  // 2) 일일 한도 (최근 24시간 rolling window). 음수 한도는 무제한으로 간주
  if (policy.dailyLimit >= 0) {
    const windowStart = nowMs - DAY_MS;
    const inWindow = past.filter((t) => t > windowStart);
    if (inWindow.length >= policy.dailyLimit) {
      return { allowed: false, reason: GUARD_REASON.DAILY_LIMIT };
    }
  }

  // 3) 최소 간격
  if (policy.minIntervalMs > 0 && past.length > 0) {
    const last = Math.max(...past);
    const elapsed = nowMs - last;
    if (elapsed < policy.minIntervalMs) {
      return {
        allowed: false,
        reason: GUARD_REASON.MIN_INTERVAL,
        retryAfterMs: policy.minIntervalMs - elapsed,
      };
    }
  }

  return { allowed: true };
}
