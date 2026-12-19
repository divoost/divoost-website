// 승인 큐 판정 로직 테스트 (P5 구조 스켈레톤).
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/approval-queue.test.ts
// Deno 배포에는 포함되지 않는다(node:test import).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateApprovalRequest,
  reduceApprovalEvent,
  evaluatePublishApprovalGate,
  APPROVAL_STATUS,
  APPROVAL_REASON,
  APPROVAL_BLOCK_REASON,
} from "./approval-queue.ts";

// P4에서 승인 큐 경유를 강제한 채널 (publish-guard의 기본 정책과 동일한 명단).
// 실제 연결은 P5 후속이므로 여기선 독립 집합으로 둔다.
const APPROVAL_REQUIRED_CHANNELS = ["tiktok", "youtube", "threads", "x"];

function evalInput(overrides?: Record<string, unknown>) {
  return {
    channels: ["facebook"],
    approvalRequiredChannels: APPROVAL_REQUIRED_CHANNELS,
    ...overrides,
  };
}

// ─── evaluateApprovalRequest (승인 요청 생성 판정) ───

test("승인 필수 채널이 대상에 포함되면 승인이 필요하다", () => {
  const r = evaluateApprovalRequest(evalInput({ channels: ["facebook", "tiktok"] }));
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.equal(r.reason, APPROVAL_REASON.CHANNEL_REQUIRES_APPROVAL);
    assert.deepEqual(r.matched_channels, ["tiktok"]);
    assert.match(r.message, /tiktok/);
  }
});

test("승인 불필요 채널만 있으면 승인이 필요 없다", () => {
  const r = evaluateApprovalRequest(evalInput({ channels: ["facebook", "instagram"] }));
  assert.equal(r.approval_required, false);
});

test("채널 목록이 null·undefined·비배열이면 승인이 필요 없다 (방어)", () => {
  for (const bad of [null, undefined, "tiktok", 42, {}]) {
    const r = evaluateApprovalRequest(evalInput({ channels: bad }));
    assert.equal(r.approval_required, false, String(bad));
  }
});

test("채널 목록이 비어있으면 승인이 필요 없다", () => {
  for (const empty of [[], ["", "   "]]) {
    const r = evaluateApprovalRequest(evalInput({ channels: empty }));
    assert.equal(r.approval_required, false, JSON.stringify(empty));
  }
});

test("여러 채널 중 하나만 승인 필수여도 승인이 필요하다 (부분 매칭)", () => {
  const r = evaluateApprovalRequest(
    evalInput({ channels: ["instagram", "youtube", "facebook"] }),
  );
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.deepEqual(r.matched_channels, ["youtube"]);
  }
});

test("중복 채널은 매칭 목록에서 제거된다", () => {
  const r = evaluateApprovalRequest(
    evalInput({ channels: ["tiktok", "tiktok", "youtube", "tiktok"] }),
  );
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.deepEqual(r.matched_channels, ["tiktok", "youtube"]);
  }
});

test("승인 필수 채널 집합을 주입하지 않으면 승인이 필요 없다 (정책 미주입)", () => {
  const r = evaluateApprovalRequest(evalInput({
    channels: ["tiktok"],
    approvalRequiredChannels: undefined,
  }));
  assert.equal(r.approval_required, false);
});

test("수동 검토를 요청하면 채널과 무관하게 승인이 필요하다", () => {
  const r = evaluateApprovalRequest(evalInput({
    channels: ["facebook"],
    requestReview: true,
  }));
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.equal(r.reason, APPROVAL_REASON.MANUAL_REVIEW_REQUESTED);
  }
});

test("채널명 앞뒤 공백을 trim해서 매칭한다", () => {
  const r = evaluateApprovalRequest(evalInput({ channels: ["  tiktok  "] }));
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.deepEqual(r.matched_channels, ["tiktok"]);
  }
});

test("비문자열 값이 섞여 있어도 무시하고 판정한다", () => {
  const r = evaluateApprovalRequest(
    evalInput({ channels: [null, 42, "youtube", {}] }),
  );
  assert.equal(r.approval_required, true);
  if (r.approval_required) {
    assert.deepEqual(r.matched_channels, ["youtube"]);
  }
});

// ─── reduceApprovalEvent (승인 상태 머신) ───

test("pending은 approve로 approved에 도달한다", () => {
  assert.equal(
    reduceApprovalEvent(APPROVAL_STATUS.PENDING, "approve"),
    APPROVAL_STATUS.APPROVED,
  );
});

test("pending은 reject로 rejected에 도달한다", () => {
  assert.equal(
    reduceApprovalEvent(APPROVAL_STATUS.PENDING, "reject"),
    APPROVAL_STATUS.REJECTED,
  );
});

test("approved에서 중복 승인은 허용되지 않는다 (null)", () => {
  assert.equal(
    reduceApprovalEvent(APPROVAL_STATUS.APPROVED, "approve"),
    null,
  );
});

test("rejected에서 재승인은 허용되지 않는다 (null) — 재요청은 신규 요청으로", () => {
  assert.equal(
    reduceApprovalEvent(APPROVAL_STATUS.REJECTED, "approve"),
    null,
  );
});

test("최종 상태에서 거부·승인 모두 허용되지 않는다 (null)", () => {
  assert.equal(reduceApprovalEvent(APPROVAL_STATUS.APPROVED, "reject"), null);
  assert.equal(reduceApprovalEvent(APPROVAL_STATUS.REJECTED, "reject"), null);
  // 게이트 판정용 "none"은 상태 머신에서 아무 전이도 허용하지 않는다
  assert.equal(reduceApprovalEvent(APPROVAL_STATUS.NONE, "approve"), null);
  assert.equal(reduceApprovalEvent(APPROVAL_STATUS.NONE, "reject"), null);
});

// ─── evaluatePublishApprovalGate (승인 없는 발행 차단 판정) ───

test("approved이면 발행을 허용한다", () => {
  const r = evaluatePublishApprovalGate({ approvalStatus: APPROVAL_STATUS.APPROVED });
  assert.equal(r.blocked, false);
});

test("pending이면 발행을 차단한다 (approval_pending)", () => {
  const r = evaluatePublishApprovalGate({ approvalStatus: APPROVAL_STATUS.PENDING });
  assert.equal(r.blocked, true);
  if (r.blocked) {
    assert.equal(r.reason, APPROVAL_BLOCK_REASON.APPROVAL_PENDING);
    assert.match(r.message, /대기/);
  }
});

test("rejected이면 발행을 차단한다 (approval_rejected)", () => {
  const r = evaluatePublishApprovalGate({ approvalStatus: APPROVAL_STATUS.REJECTED });
  assert.equal(r.blocked, true);
  if (r.blocked) {
    assert.equal(r.reason, APPROVAL_BLOCK_REASON.APPROVAL_REJECTED);
  }
});

test("승인 요청이 없으면 발행을 차단한다 (approval_missing, fail-closed)", () => {
  const r = evaluatePublishApprovalGate({ approvalStatus: APPROVAL_STATUS.NONE });
  assert.equal(r.blocked, true);
  if (r.blocked) {
    assert.equal(r.reason, APPROVAL_BLOCK_REASON.APPROVAL_MISSING);
  }
});

test("알 수 없는 상태·비문자열 입력도 발행을 차단한다 (fail-closed)", () => {
  for (const bad of ["expired", "", null, undefined, 42, {}]) {
    const r = evaluatePublishApprovalGate({ approvalStatus: bad });
    assert.equal(r.blocked, true, String(bad));
    if (r.blocked) {
      assert.equal(r.reason, APPROVAL_BLOCK_REASON.APPROVAL_MISSING, String(bad));
    }
  }
});
