// 승인 큐 판정 로직 (순수 — DB·네트워크 접근 없음, P5 구조 스켈레톤)
// 목적: 발행 전 승인 큐 경유 여부를 판정하고, 승인 없는 발행을 차단하는 순수 로직을 제공한다.
//   ① evaluateApprovalRequest        — 승인 요청 생성 판정 (승인 필수 채널/수동 검토 대상 여부)
//   ② reduceApprovalEvent            — 승인 상태 머신 (pending → approved|rejected)
//   ③ evaluatePublishApprovalGate    — 승인 없는 발행 시도 차단 판정 (publish-guard의 needs_approval와 연결 가능)
// 실제 승인 요청 저장(DB 테이블)은 운영 스키마 변경이 필요하므로 마스터 승인 게이트로 별도 처리한다.
// 이 모듈은 판정만 수행하며, 호출부(Edge Function)가 채널 정책·승인 상태를 주입한다(fail-closed).

// 승인 요청 상태 (매직스트링 상수화).
// NONE은 "승인 요청이 아직 없음"을 나타내는 게이트 판정 전용 값으로, 상태 머신에서는 시작점이 아니다.
export const APPROVAL_STATUS = {
  NONE: "none",
  PENDING: "pending", // 승인 대기 중
  APPROVED: "approved", // 승인 완료 — 발행 가능
  REJECTED: "rejected", // 거부됨 — 재요청은 신규 승인 요청으로
} as const;

export type ApprovalStatus = (typeof APPROVAL_STATUS)[keyof typeof APPROVAL_STATUS];

// 승인 요청 생성 사유 코드
export const APPROVAL_REASON = {
  CHANNEL_REQUIRES_APPROVAL: "channel_requires_approval", // 대상 채널이 승인 필수
  MANUAL_REVIEW_REQUESTED: "manual_review_requested", // 사용자가 수동 검토 요청
} as const;

export type ApprovalReason = (typeof APPROVAL_REASON)[keyof typeof APPROVAL_REASON];

export interface ApprovalEvaluationInput {
  channels: unknown; // 발행 대상 채널 목록 (외부 입력이므로 unknown으로 방어)
  approvalRequiredChannels?: Iterable<string> | null; // 승인 필수 채널 집합 (호출부가 정책 주입, 예: publish-guard 정책에서 파생)
  requestReview?: boolean; // 사용자가 수동 검토를 요청했는지
}

export interface ApprovalEvaluationRequired {
  approval_required: true;
  reason: ApprovalReason;
  message: string;
  matched_channels: string[]; // 승인 필수로 걸린 채널 (trim 후, 중복 제거, 입력 순서 유지)
}

export interface ApprovalEvaluationNotRequired {
  approval_required: false;
}

export type ApprovalEvaluationResult =
  | ApprovalEvaluationRequired
  | ApprovalEvaluationNotRequired;

/**
 * 승인 요청 생성이 필요한지 판정한다. 부작용 없음.
 * 판정 우선순위: 수동 검토 요청 → 승인 필수 채널 포함 여부.
 * 승인 필수 채널 집합 미주입 시 "승인 필수 채널 없음"으로 간주한다.
 * 이 판정 자체는 차단이 아니라 큐 경유 여부를 정하는 것이므로 보수 기본값을 쓰지 않고,
 * 실제 발행 차단은 evaluatePublishApprovalGate가 fail-closed로 담당한다.
 */
export function evaluateApprovalRequest(
  input: ApprovalEvaluationInput,
): ApprovalEvaluationResult {
  // 1) 사용자 수동 검토 요청: 채널과 무관하게 승인 큐 경유
  if (input.requestReview === true) {
    return {
      approval_required: true,
      reason: APPROVAL_REASON.MANUAL_REVIEW_REQUESTED,
      message: "사용자가 수동 검토를 요청했습니다. 승인 큐에 등록합니다.",
      matched_channels: [],
    };
  }

  // 2) 승인 필수 채널 포함 여부. 외부 입력이므로 문자열이 아닌 값은 무시하고 공백만 있는 값은 제거한다
  const raw = Array.isArray(input.channels) ? input.channels : [];
  const channels = raw
    .filter((c): c is string => typeof c === "string")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const requiredSet = new Set(
    input.approvalRequiredChannels
      ? Array.from(input.approvalRequiredChannels, (c) => (typeof c === "string" ? c.trim() : ""))
      : [],
  );

  const matched: string[] = [];
  const seen = new Set<string>();
  for (const ch of channels) {
    if (requiredSet.has(ch) && !seen.has(ch)) {
      seen.add(ch);
      matched.push(ch);
    }
  }

  if (matched.length === 0) {
    return { approval_required: false };
  }
  return {
    approval_required: true,
    reason: APPROVAL_REASON.CHANNEL_REQUIRES_APPROVAL,
    message: `승인이 필요한 채널이 포함돼 있습니다: ${matched.join(", ")}. 발행 전 승인 큐 경유가 필요합니다.`,
    matched_channels: matched,
  };
}

// 승인 상태 전이 이벤트
export type ApprovalEvent = "approve" | "reject";

// 유효 전이표: pending → approved|rejected (최종 상태는 되돌릴 수 없음)
const APPROVAL_TRANSITIONS: Partial<
  Record<ApprovalStatus, Partial<Record<ApprovalEvent, ApprovalStatus>>>
> = {
  [APPROVAL_STATUS.PENDING]: {
    approve: APPROVAL_STATUS.APPROVED,
    reject: APPROVAL_STATUS.REJECTED,
  },
};

/**
 * 승인 상태를 전이한다. 허용되지 않는 전이(중복 승인, 거부 후 재승인 등)는 null을 반환한다.
 * 거부 후 재요청은 기존 요청을 재사용하지 않고 신규 승인 요청을 만드는 흐름을 전제한다.
 */
export function reduceApprovalEvent(
  current: ApprovalStatus,
  event: ApprovalEvent,
): ApprovalStatus | null {
  return APPROVAL_TRANSITIONS[current]?.[event] ?? null;
}

// 발행 차단 사유 코드
export const APPROVAL_BLOCK_REASON = {
  APPROVAL_MISSING: "approval_missing", // 승인 요청 없음 (fail-closed)
  APPROVAL_PENDING: "approval_pending", // 승인 대기 중
  APPROVAL_REJECTED: "approval_rejected", // 승인 거부됨
} as const;

export type ApprovalBlockReason =
  (typeof APPROVAL_BLOCK_REASON)[keyof typeof APPROVAL_BLOCK_REASON];

export interface PublishApprovalGateInput {
  approvalStatus: unknown; // 승인 요청 상태 ("none" 포함). 외부 주입값이므로 unknown으로 방어
}

export interface PublishApprovalGateBlocked {
  blocked: true;
  reason: ApprovalBlockReason;
  message: string;
}

export interface PublishApprovalGateAllowed {
  blocked: false;
}

export type PublishApprovalGateResult =
  | PublishApprovalGateBlocked
  | PublishApprovalGateAllowed;

/**
 * 승인 없는 발행 시도를 차단하는지 판정한다. 부작용 없음. (fail-closed)
 * approved만 통과하고, 그 외(pending/rejected/none/알 수 없는 값)는 전부 차단한다.
 * publish-guard의 needs_approval 판정과 연결할 때 이 결과를 approved 입력으로 쓴다 (P5 후속).
 */
export function evaluatePublishApprovalGate(
  input: PublishApprovalGateInput,
): PublishApprovalGateResult {
  switch (input.approvalStatus) {
    case APPROVAL_STATUS.APPROVED:
      return { blocked: false };
    case APPROVAL_STATUS.PENDING:
      return {
        blocked: true,
        reason: APPROVAL_BLOCK_REASON.APPROVAL_PENDING,
        message: "승인 대기 중입니다. 승인 완료 후 발행할 수 있습니다.",
      };
    case APPROVAL_STATUS.REJECTED:
      return {
        blocked: true,
        reason: APPROVAL_BLOCK_REASON.APPROVAL_REJECTED,
        message: "승인이 거부됐습니다. 반려 사유를 확인한 뒤 다시 제출해주세요.",
      };
    default:
      // 요청 없음(none) + 알 수 없는 값: 평가 불가 시 발행을 허용하지 않는다(fail-closed)
      return {
        blocked: true,
        reason: APPROVAL_BLOCK_REASON.APPROVAL_MISSING,
        message: "승인 요청이 없습니다. 발행 전 승인 큐에 등록해야 합니다.",
      };
  }
}
