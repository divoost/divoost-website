// 숏폼 작업큐 판정 로직 (순수 — DB·네트워크 접근 없음)
// 목적: shorts.html 데모의 "영상 생성 요청"을 작업큐로 연결할 때
//   ① 입력 검증 ② held/queued 판정 ③ 평 상태 머신을 제공한다.
// 실제 렌더 호출은 P3(비용 게이트)에서 연결한다. 키가 없으면 과금 없이 보류(held)한다.
// 호출부(Edge Function)가 키 유무·잔액·요금제 여부를 주입한다(fail-closed).

import { VIDEO_MODELS } from "./ai-models.ts";

// 작업 상태 (매직스트링 상수화)
export const JOB_STATUS = {
  HELD: "held", // 보류 — 재시도 가능한 사유로 실행하지 않음
  QUEUED: "queued", // 작업큐 등록 완료, 렌더 대기
  GENERATING: "generating", // 렌더 진행 중
  SUCCEEDED: "succeeded", // 완료
  FAILED: "failed", // 실패
} as const;

export type JobStatus = (typeof JOB_STATUS)[keyof typeof JOB_STATUS];

// 보류 사유 코드
export const JOB_REASON = {
  PROVIDER_KEYS_MISSING: "provider_keys_missing", // 렌더 공급자 키 미설정 → 503
  INSUFFICIENT_CREDITS: "insufficient_credits", // 크레딧 부족 → 402
  PREMIUM_PLAN_REQUIRED: "premium_plan_required", // Pro 이상 플랜 필요 → 403
} as const;

export type JobReason = (typeof JOB_REASON)[keyof typeof JOB_REASON];

// 보류 사유 → HTTP 상태 매핑 (Edge Function 응답용)
export function heldHttpStatus(reason: JobReason): number {
  switch (reason) {
    case JOB_REASON.PROVIDER_KEYS_MISSING:
      return 503;
    case JOB_REASON.INSUFFICIENT_CREDITS:
      return 402;
    case JOB_REASON.PREMIUM_PLAN_REQUIRED:
      return 403;
  }
}

export interface ShortsJobRequest {
  title: string; // 숏폼 제목 (trim 후 1~100자)
  script: string; // 대본 (trim 후 10~2000자)
  modelKey: string; // VIDEO_MODELS 키
  aspect: string; // "9:16" | "16:9" | "1:1" | "4:5" (기본 9:16)
  durationSec: number; // 1~60 정수 (기본 모델 defaultDuration)
}

export type ValidationResult =
  | { ok: true; value: ShortsJobRequest }
  | { ok: false; errors: string[] };

const TITLE_MAX = 100;
const SCRIPT_MIN = 10;
const SCRIPT_MAX = 2000;
const DURATION_MIN = 1;
const DURATION_MAX = 60;
const ASPECTS = ["9:16", "16:9", "1:1", "4:5"];

/**
 * 작업 요청 입력을 검증하고 기본값을 채운다. 부작용 없음.
 * 외부 입력(사용자 요청)이므로 타입 불명 입력까지 방어한다.
 */
export function validateShortsJobRequest(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: ["요청 본문이 객체가 아닙니다"] };
  }
  const raw = input as Record<string, unknown>;

  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (title.length === 0) errors.push("제목이 비어있습니다");
  else if (title.length > TITLE_MAX) errors.push(`제목은 ${TITLE_MAX}자 이내여야 합니다`);

  const script = typeof raw.script === "string" ? raw.script.trim() : "";
  if (script.length < SCRIPT_MIN) errors.push(`대본은 ${SCRIPT_MIN}자 이상이어야 합니다`);
  else if (script.length > SCRIPT_MAX) errors.push(`대본은 ${SCRIPT_MAX}자 이내여야 합니다`);

  const modelKey = typeof raw.modelKey === "string" ? raw.modelKey : "";
  const model = VIDEO_MODELS[modelKey]; // 영상 카탈로그에 없으면 거부(이미지/텍스트 키 포함)
  if (!model) errors.push(`지원하지 않는 영상 모델입니다: ${modelKey || "(비어있음)"}`);

  let aspect = typeof raw.aspect === "string" ? raw.aspect : "9:16";
  if (!ASPECTS.includes(aspect)) errors.push(`지원하지 않는 화멸비입니다: ${aspect}`);

  let durationSec = typeof raw.durationSec === "number" ? raw.durationSec : NaN;
  if (raw.durationSec === undefined || raw.durationSec === null) {
    durationSec = model?.defaultDuration || 5;
  } else if (
    !Number.isInteger(durationSec) ||
    durationSec < DURATION_MIN ||
    durationSec > DURATION_MAX
  ) {
    errors.push(`durationSec는 ${DURATION_MIN}~${DURATION_MAX} 정수여야 합니다`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { title, script, modelKey, aspect, durationSec } };
}

export interface DispatchInput {
  request: ShortsJobRequest;
  videoKeysAvailable: boolean; // REPLICATE_API_KEY/FAL_API_KEY 중 하나 이상 설정 여부(호출부 주입)
  creditsCents: number; // 사용자 보유 크레딧(센트)
  requiredCents: number; // 이번 작업 판매가(센트, calcChargeCents)
  premiumAllowed: boolean; // Pro 이상 플랜 여부
  nowMs: number; // 등록 시각(ms epoch)
  makeJobId?: () => string; // job id 생성기(테스트에서 결정적 값 주입용)
}

export interface ShortsJob {
  id: string;
  status: JobStatus;
  request: ShortsJobRequest;
  createdAtMs: number;
  outputUrl?: string; // 렌더 성공 시 결과 영상 URL (GET 평에 포함)
  error?: string; // 실패 사유 (GET 평에 포함, 최대 500자)
}

export type DispatchResult =
  | { status: typeof JOB_STATUS.QUEUED; job: ShortsJob }
  | { status: typeof JOB_STATUS.HELD; reason: JobReason; message: string; retryable: boolean };

function defaultJobId(nowMs: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `job_${nowMs.toString(36)}_${rand}`;
}

/**
 * 작업 등록을 판정한다. 부작용 없음.
 * 차단 우선순위: 공급자 키 → 프리미엄 플랜 → 크레딧.
 * 크레딧/요금제 정보는 호출부가 DB 조회 후 주입하며, 조회 실패는 호출부가 보류(fail-closed)한다.
 */
export function evaluateShortsDispatch(input: DispatchInput): DispatchResult {
  const { request, videoKeysAvailable, creditsCents, requiredCents, premiumAllowed, nowMs } = input;
  const model = VIDEO_MODELS[request.modelKey];

  // 1) 렌더 공급자 키: 없으면 실호출이 불가능하므로 과금 없이 보류
  if (!videoKeysAvailable) {
    return {
      status: JOB_STATUS.HELD,
      reason: JOB_REASON.PROVIDER_KEYS_MISSING,
      message: "영상 렌더 공급자 키가 아직 설정되지 않았습니다. 관리자가 키를 등록하면 재시도할 수 있습니다.",
      retryable: true,
    };
  }

  // 2) 프리미엄 모델: 요금제 부족 시 보류
  if (model?.premium && !premiumAllowed) {
    return {
      status: JOB_STATUS.HELD,
      reason: JOB_REASON.PREMIUM_PLAN_REQUIRED,
      message: "해당 모델은 Pro 이상 플랜 전용입니다. 플랜을 업그레이드하면 사용할 수 있습니다.",
      retryable: true,
    };
  }

  // 3) 크레딧: 유효하지 않은 필요액은 무한대로 취급해 묣 과금을 방지
  const required = Number.isFinite(requiredCents) ? Math.max(0, requiredCents) : Infinity;
  if (!Number.isFinite(creditsCents) || creditsCents < required) {
    return {
      status: JOB_STATUS.HELD,
      reason: JOB_REASON.INSUFFICIENT_CREDITS,
      message: "크레딧이 부족합니다. 요금제 페이지에서 크레딧을 충전한 뒤 재시도해주세요.",
      retryable: true,
    };
  }

  const makeJobId = input.makeJobId || (() => defaultJobId(nowMs));
  return {
    status: JOB_STATUS.QUEUED,
    job: {
      id: makeJobId(),
      status: JOB_STATUS.QUEUED,
      request,
      createdAtMs: nowMs,
    },
  };
}

// 작업 상태 전이 이벤트
export type JobEvent = "start" | "succeed" | "fail";

// 유효 전이표: queued → generating → succeeded|failed
const TRANSITIONS: Partial<Record<JobStatus, Partial<Record<JobEvent, JobStatus>>>> = {
  [JOB_STATUS.QUEUED]: { start: JOB_STATUS.GENERATING },
  [JOB_STATUS.GENERATING]: { succeed: JOB_STATUS.SUCCEEDED, fail: JOB_STATUS.FAILED },
};

/**
 * 작업 상태를 전이한다. 허용되지 않는 전이는 null을 반환한다(호출부가 로그 후 무시).
 */
export function reduceJobEvent(current: JobStatus, event: JobEvent): JobStatus | null {
  return TRANSITIONS[current]?.[event] ?? null;
}
