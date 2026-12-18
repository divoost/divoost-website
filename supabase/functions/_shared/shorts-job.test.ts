// shorts-job 테스트 (숏폼 작업큐 판정 로직).
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/shorts-job.test.ts
// Deno 배포에는 포함되지 않는다(node:test import).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateShortsJobRequest,
  evaluateShortsDispatch,
  reduceJobEvent,
  JOB_STATUS,
  JOB_REASON,
  heldHttpStatus,
} from "./shorts-job.ts";

const NOW = 1_000_000_000_000; // 고정 시각(ms)

function validInput(overrides?: Record<string, unknown>) {
  return {
    title: "15초 데일리 케어 숏폼",
    script: "아침 스킨케어, 바쁜 날에도 간단하게 ✨",
    modelKey: "kling-2",
    ...overrides,
  };
}

// ─── validateShortsJobRequest ───

test("유효한 입력이면 기본값을 채워 통과한다", () => {
  const r = validateShortsJobRequest(validInput());
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.aspect, "9:16");
    assert.equal(r.value.durationSec, 5); // kling-2 defaultDuration
  }
});

test("null·undefined·배열 입력은 거부한다", () => {
  for (const bad of [null, undefined, [], "str", 42]) {
    const r = validateShortsJobRequest(bad);
    assert.equal(r.ok, false, String(bad));
  }
});

test("제목이 비어있으면 거부한다", () => {
  for (const bad of ["", "   "]) {
    const r = validateShortsJobRequest(validInput({ title: bad }));
    assert.equal(r.ok, false);
  }
});

test("대본이 너무 짧으면 거부한다", () => {
  const r = validateShortsJobRequest(validInput({ script: "짧음" }));
  assert.equal(r.ok, false);
});

test("대본이 너무 길면 거부한다", () => {
  const r = validateShortsJobRequest(validInput({ script: "a".repeat(2001) }));
  assert.equal(r.ok, false);
});

test("모델 카탈로그에 없는 모델이면 거부한다", () => {
  const r = validateShortsJobRequest(validInput({ modelKey: "not-a-model" }));
  assert.equal(r.ok, false);
});

test("영상이 아닌 이미지 모델 키면 거부한다", () => {
  const r = validateShortsJobRequest(validInput({ modelKey: "flux-schnell" }));
  assert.equal(r.ok, false);
});

test("지원하지 않는 화멸비면 거부한다", () => {
  const r = validateShortsJobRequest(validInput({ aspect: "21:9" }));
  assert.equal(r.ok, false);
});

test("지원 화멸비 4종은 통과한다", () => {
  for (const aspect of ["9:16", "16:9", "1:1", "4:5"]) {
    const r = validateShortsJobRequest(validInput({ aspect }));
    assert.equal(r.ok, true, aspect);
  }
});

test("durationSec 경계값을 검증한다 (0·음수·61·NaN·소수 거부, 1·60 통과)", () => {
  for (const bad of [0, -1, 61, NaN, 2.5]) {
    const r = validateShortsJobRequest(validInput({ durationSec: bad }));
    assert.equal(r.ok, false, String(bad));
  }
  for (const good of [1, 60]) {
    const r = validateShortsJobRequest(validInput({ durationSec: good }));
    assert.equal(r.ok, true, String(good));
  }
});

// ─── evaluateShortsDispatch ───

function dispatchInput(overrides?: Record<string, unknown>) {
  return {
    request: validInput(),
    videoKeysAvailable: false, // 기본: 키 없음(현실 상태)
    creditsCents: 0,
    requiredCents: 35, // kling-2 5초 판매가(7c/s × 5)
    premiumAllowed: false,
    nowMs: NOW,
    makeJobId: () => "job_test_1",
    ...overrides,
  };
}

test("영상 공급자 키가 없으면 보류(held)하고 503을 매핑한다", () => {
  const r = evaluateShortsDispatch(dispatchInput());
  assert.equal(r.status, JOB_STATUS.HELD);
  if (r.status === JOB_STATUS.HELD) {
    assert.equal(r.reason, JOB_REASON.PROVIDER_KEYS_MISSING);
    assert.equal(heldHttpStatus(r.reason), 503);
    assert.equal(r.retryable, true);
    assert.match(r.message, /키/);
  }
});

test("공급자 키가 있으면 작업을 큐에 등록한다", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    videoKeysAvailable: true,
    creditsCents: 100,
  }));
  assert.equal(r.status, JOB_STATUS.QUEUED);
  if (r.status === JOB_STATUS.QUEUED) {
    assert.equal(r.job.id, "job_test_1"); // 주입한 ID가 그대로 쓰인다
    assert.equal(r.job.status, JOB_STATUS.QUEUED);
    assert.equal(r.job.createdAtMs, NOW);
    assert.equal(r.job.request.modelKey, "kling-2");
  }
});

test("크레딧이 부족하면 보류하고 402를 매핑한다", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    videoKeysAvailable: true,
    creditsCents: 34, // 필요 35보다 1 적음 (경계)
    requiredCents: 35,
  }));
  assert.equal(r.status, JOB_STATUS.HELD);
  if (r.status === JOB_STATUS.HELD) {
    assert.equal(r.reason, JOB_REASON.INSUFFICIENT_CREDITS);
    assert.equal(heldHttpStatus(r.reason), 402);
    assert.equal(r.retryable, true);
  }
});

test("크레딧이 정확히 일치하면 통과한다 (경계값)", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    videoKeysAvailable: true,
    creditsCents: 35,
    requiredCents: 35,
  }));
  assert.equal(r.status, JOB_STATUS.QUEUED);
});

test("필요 크레딧이 유효하지 않으면 무한대로 취급해 보류한다 (묣 과금 방지)", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    videoKeysAvailable: true,
    creditsCents: 999999,
    requiredCents: NaN,
  }));
  assert.equal(r.status, JOB_STATUS.HELD);
  if (r.status === JOB_STATUS.HELD) {
    assert.equal(r.reason, JOB_REASON.INSUFFICIENT_CREDITS);
  }
});

test("프리미엄 모델을 묣 요금제가 요청하면 보류하고 403을 매핑한다", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    request: validInput({ modelKey: "runway-gen3" }),
    videoKeysAvailable: true,
    creditsCents: 9999,
    requiredCents: 85, // runway-gen3 5초 판매가(17c/s × 5)
  }));
  assert.equal(r.status, JOB_STATUS.HELD);
  if (r.status === JOB_STATUS.HELD) {
    assert.equal(r.reason, JOB_REASON.PREMIUM_PLAN_REQUIRED);
    assert.equal(heldHttpStatus(r.reason), 403);
    assert.equal(r.retryable, true);
  }
});

test("프리미엄 모델이 허용되면 통과한다", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    request: validInput({ modelKey: "runway-gen3" }),
    videoKeysAvailable: true,
    creditsCents: 9999,
    requiredCents: 85,
    premiumAllowed: true,
  }));
  assert.equal(r.status, JOB_STATUS.QUEUED);
});

test("makeJobId를 주입하지 않으면 기본 생성기로 job id를 만든다", () => {
  const r = evaluateShortsDispatch(dispatchInput({
    videoKeysAvailable: true,
    creditsCents: 100,
    makeJobId: undefined,
  }));
  assert.equal(r.status, JOB_STATUS.QUEUED);
  if (r.status === JOB_STATUS.QUEUED) {
    assert.match(r.job.id, /^job_/);
  }
});

// ─── reduceJobEvent (상태 머신) ───

test("queued는 start로 generating으로 전이한다", () => {
  assert.equal(reduceJobEvent(JOB_STATUS.QUEUED, "start"), JOB_STATUS.GENERATING);
});

test("generating은 succeed·fail로 최종 상태에 도달한다", () => {
  assert.equal(reduceJobEvent(JOB_STATUS.GENERATING, "succeed"), JOB_STATUS.SUCCEEDED);
  assert.equal(reduceJobEvent(JOB_STATUS.GENERATING, "fail"), JOB_STATUS.FAILED);
});

test("허용되지 않는 전이는 null을 반환한다", () => {
  assert.equal(reduceJobEvent(JOB_STATUS.QUEUED, "succeed"), null);
  assert.equal(reduceJobEvent(JOB_STATUS.HELD, "start"), null);
  assert.equal(reduceJobEvent(JOB_STATUS.SUCCEEDED, "fail"), null);
  assert.equal(reduceJobEvent(JOB_STATUS.FAILED, "start"), null);
});
