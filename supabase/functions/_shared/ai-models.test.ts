// ai-models 가격/마진 계산 테스트 (수익 직결 로직).
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/ai-models.test.ts
// Deno 배포에는 포함되지 않는다(node:test import).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calcChargeCents,
  calcCostCents,
  IMAGE_MODELS,
  VIDEO_MODELS,
  TEXT_MODELS,
} from "./ai-models.ts";

// ── 알 수 없는 모델 ──
test("알 수 없는 모델은 판매가/원가 모두 0을 반환한다", () => {
  assert.equal(calcChargeCents("image", "nope"), 0);
  assert.equal(calcCostCents("video", "nope"), 0);
  assert.equal(calcChargeCents("text", "nope"), 0);
});

// ── per_call (텍스트) ──
test("텍스트(per_call) haiku는 원가 1, 판매가 2센트다", () => {
  assert.equal(calcCostCents("text", "claude-haiku-5-5"), 1);
  assert.equal(calcChargeCents("text", "claude-haiku-5-5"), 2);
});

test("per_call 모델은 duration을 무시한다", () => {
  assert.equal(calcChargeCents("text", "claude-haiku-5-5", 99), 2);
});

// ── per_second (영상) ──
test("영상(per_second) pika는 duration 생략 시 defaultDuration(5초)로 계산한다", () => {
  // 원가 6/초 × 5초 = 30, 판매가 ceil(6×1.7)=11/초 × 5초 = 55
  assert.equal(calcCostCents("video", "pika-2.0"), 30);
  assert.equal(calcChargeCents("video", "pika-2.0"), 55);
});

test("영상 duration이 2배면 판매가도 2배다", () => {
  const d5 = calcChargeCents("video", "pika-2.0", 5);
  const d10 = calcChargeCents("video", "pika-2.0", 10);
  assert.equal(d10, d5 * 2);
});

test("영상 모델마다 다른 defaultDuration을 적용한다 (hailuo=6초)", () => {
  // hailuo 원가 5/초 × 기본 6초 = 30
  assert.equal(calcCostCents("video", "hailuo"), 30);
});

// ── 손실 방지 불변식 (전체 카탈로그 순회) ──
test("모든 모델은 판매가가 원가 이상이다 (손실 금지)", () => {
  const all = { ...IMAGE_MODELS, ...VIDEO_MODELS, ...TEXT_MODELS };
  for (const [key, m] of Object.entries(all)) {
    assert.ok(
      m.chargedPerUnitCents >= m.costPerUnitCents,
      `${key}: 판매가(${m.chargedPerUnitCents}) < 원가(${m.costPerUnitCents})`
    );
  }
});

test("모든 모델의 원가·판매가는 양수다", () => {
  const all = { ...IMAGE_MODELS, ...VIDEO_MODELS, ...TEXT_MODELS };
  for (const [key, m] of Object.entries(all)) {
    assert.ok(m.costPerUnitCents > 0, `${key}: 원가가 0 이하`);
    assert.ok(m.chargedPerUnitCents > 0, `${key}: 판매가가 0 이하`);
  }
});

test("영상 모델은 모두 per_second이고 defaultDuration을 갖는다", () => {
  for (const [key, m] of Object.entries(VIDEO_MODELS)) {
    assert.equal(m.unitType, "per_second", `${key}: unitType 불일치`);
    assert.ok((m.defaultDuration || 0) > 0, `${key}: defaultDuration 누락`);
  }
});
