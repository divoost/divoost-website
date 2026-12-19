// publish-guard 테스트.
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/publish-guard.test.ts
// Deno 배포에는 포함되지 않는다(node:test import).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluatePublishGuard,
  evaluatePublishGuardWithHistory,
  GUARD_REASON,
  DEFAULT_CHANNEL_POLICIES,
  type ChannelPolicy,
} from "./publish-guard.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const basePolicy: ChannelPolicy = {
  dailyLimit: 10,
  minIntervalMs: 30 * MIN,
  requiresApproval: false,
};

test("승인 필요 채널인데 미승인이면 차단한다", () => {
  const r = evaluatePublishGuard({
    nowMs: 1_000 * HOUR,
    recentPublishMs: [],
    approved: false,
    policy: { ...basePolicy, requiresApproval: true },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.NEEDS_APPROVAL);
});

test("승인 필요 채널이 승인되면 통과한다", () => {
  const r = evaluatePublishGuard({
    nowMs: 1_000 * HOUR,
    recentPublishMs: [],
    approved: true,
    policy: { ...basePolicy, requiresApproval: true },
  });
  assert.equal(r.allowed, true);
});

test("최근 24시간 발행 수가 한도에 도달하면 차단한다", () => {
  const now = 1_000 * HOUR;
  const history = Array.from({ length: 10 }, (_, i) => now - i * HOUR); // 10건, 모두 24h 내
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: history,
    approved: true,
    policy: { ...basePolicy, minIntervalMs: 0 },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.DAILY_LIMIT);
});

test("24시간 밖의 발행은 한도 집계에서 제외한다", () => {
  const now = 1_000 * HOUR;
  const history = Array.from({ length: 10 }, (_, i) => now - 25 * HOUR - i * HOUR); // 모두 24h 밖
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: history,
    approved: true,
    policy: { ...basePolicy, minIntervalMs: 0 },
  });
  assert.equal(r.allowed, true);
});

test("직전 발행과의 간격이 최소 간격보다 짧으면 차단하고 남은 시간을 돌려준다", () => {
  const now = 1_000 * HOUR;
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: [now - 10 * MIN], // 10분 전
    approved: true,
    policy: { ...basePolicy, minIntervalMs: 30 * MIN },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.MIN_INTERVAL);
  assert.equal(r.retryAfterMs, 20 * MIN);
});

test("최소 간격을 충족하면 통과한다", () => {
  const now = 1_000 * HOUR;
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: [now - 40 * MIN],
    approved: true,
    policy: { ...basePolicy, minIntervalMs: 30 * MIN },
  });
  assert.equal(r.allowed, true);
});

test("발행 이력이 비어 있으면 통과한다", () => {
  const r = evaluatePublishGuard({
    nowMs: 1_000 * HOUR,
    recentPublishMs: [],
    approved: true,
    policy: basePolicy,
  });
  assert.equal(r.allowed, true);
});

test("정책이 없는 채널은 차단한다(unknown_channel)", () => {
  const r = evaluatePublishGuard({
    nowMs: 1_000 * HOUR,
    recentPublishMs: [],
    approved: true,
    policy: null,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.UNKNOWN_CHANNEL);
});

test("미래 시각이 섞여 있어도 간격 계산에서 제외한다", () => {
  const now = 1_000 * HOUR;
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: [now + 5 * HOUR, now - 40 * MIN], // 미래값 1개 + 과거값 1개
    approved: true,
    policy: { ...basePolicy, minIntervalMs: 30 * MIN },
  });
  assert.equal(r.allowed, true); // 과거(40분 전) 기준이면 간격 충족
});

test("일일 한도가 0이면 항상 차단한다", () => {
  const r = evaluatePublishGuard({
    nowMs: 1_000 * HOUR,
    recentPublishMs: [],
    approved: true,
    policy: { ...basePolicy, dailyLimit: 0 },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.DAILY_LIMIT);
});

test("일일 한도가 음수면 무제한으로 간주한다", () => {
  const now = 1_000 * HOUR;
  const history = Array.from({ length: 100 }, (_, i) => now - i * MIN);
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: history,
    approved: true,
    policy: { dailyLimit: -1, minIntervalMs: 0, requiresApproval: false },
  });
  assert.equal(r.allowed, true);
});

test("기본 정책(facebook/instagram)이 보수적 값으로 정의돼 있다", () => {
  for (const ch of ["facebook", "instagram"]) {
    const p = DEFAULT_CHANNEL_POLICIES[ch];
    assert.ok(p, `${ch} 정책 존재`);
    assert.ok(p.dailyLimit > 0 && p.dailyLimit <= 25, `${ch} 한도 보수적`);
    assert.ok(p.minIntervalMs > 0, `${ch} 간격 존재`);
  }
});

test("기본 정책으로 한도 초과 시 차단된다(instagram 25건)", () => {
  const now = 1_000 * HOUR;
  const history = Array.from({ length: 25 }, (_, i) => now - i * 10 * MIN);
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: history,
    approved: true,
    policy: DEFAULT_CHANNEL_POLICIES.instagram,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.DAILY_LIMIT);
});

test("이력 조회가 실패하면 발행을 보류하고(fail-closed) 오류를 로그로 남긴다", async (t) => {
  const errorMock = t.mock.method(console, "error", () => {});
  const r = await evaluatePublishGuardWithHistory({
    nowMs: 1_000 * HOUR,
    approved: true,
    policy: basePolicy,
    loadRecentPublishMs: async () => {
      throw new Error("db connection timeout");
    },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.HISTORY_UNAVAILABLE);
  assert.equal(r.retryAfterMs, undefined);
  assert.equal(errorMock.mock.calls.length, 1);
  const logged = JSON.parse(String(errorMock.mock.calls[0].arguments[0]));
  assert.equal(logged.evt, "publish_guard_history_error");
  assert.equal(logged.message, "db connection timeout");
});

test("이력 조회가 null/undefined를 반환하더라도 안전하게 빈 이력으로 처리한다", async () => {
  for (const empty of [null, undefined]) {
    const r = await evaluatePublishGuardWithHistory({
      nowMs: 1_000 * HOUR,
      approved: true,
      policy: basePolicy,
      loadRecentPublishMs: async () => empty,
    });
    assert.equal(r.allowed, true);
  }
});

test("이력 조회 성공 시 조회된 이력으로 간격·한도를 판정한다", async () => {
  const now = 1_000 * HOUR;
  const r = await evaluatePublishGuardWithHistory({
    nowMs: now,
    approved: true,
    policy: basePolicy,
    loadRecentPublishMs: async () => [now - 5 * MIN],
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.MIN_INTERVAL);
  assert.equal(r.retryAfterMs, 25 * MIN);
});

test("알 수 없는 채널이거나 미승인이면 이력 조회 없이 차단한다", async () => {
  let called = 0;
  const loadRecentPublishMs = async () => {
    called++;
    return [];
  };

  const unknown = await evaluatePublishGuardWithHistory({
    nowMs: 1_000 * HOUR,
    approved: true,
    policy: null,
    loadRecentPublishMs,
  });
  assert.equal(unknown.reason, GUARD_REASON.UNKNOWN_CHANNEL);

  const unapproved = await evaluatePublishGuardWithHistory({
    nowMs: 1_000 * HOUR,
    approved: false,
    policy: { ...basePolicy, requiresApproval: true },
    loadRecentPublishMs,
  });
  assert.equal(unapproved.reason, GUARD_REASON.NEEDS_APPROVAL);
  assert.equal(called, 0);
});

// --- P4 다채널 확장: 신규 채널(tiktok/youtube/threads/x) 정책 ---
// 어댑터 미구현 상태에서 실발행을 막기 위해 requiresApproval로 승인 큐 경유를 강제한다.

test("신규 채널(tiktok/youtube/threads/x) 정책이 존재하고 승인이 필요하다", () => {
  for (const ch of ["tiktok", "youtube", "threads", "x"]) {
    const p = DEFAULT_CHANNEL_POLICIES[ch];
    assert.ok(p, `${ch} 정책 존재`);
    assert.equal(p.requiresApproval, true, `${ch} 승인 큐 경유 강제`);
    assert.ok(p.dailyLimit > 0 && p.dailyLimit <= 25, `${ch} 일일 한도 보수적`);
    assert.equal(p.minIntervalMs, 5 * MIN, `${ch} 최소 간격 5분`);
  }
});

test("신규 채널은 미승인이면 발행을 차단한다(needs_approval)", () => {
  for (const ch of ["tiktok", "youtube", "threads", "x"]) {
    const r = evaluatePublishGuard({
      nowMs: 1_000 * HOUR,
      recentPublishMs: [],
      approved: false,
      policy: DEFAULT_CHANNEL_POLICIES[ch],
    });
    assert.equal(r.allowed, false, `${ch} 차단`);
    assert.equal(r.reason, GUARD_REASON.NEEDS_APPROVAL);
  }
});

test("신규 채널은 미승인 시 이력 조회 없이 차단한다", async () => {
  let called = 0;
  const loadRecentPublishMs = async () => {
    called++;
    return [];
  };
  const r = await evaluatePublishGuardWithHistory({
    nowMs: 1_000 * HOUR,
    approved: false,
    policy: DEFAULT_CHANNEL_POLICIES.tiktok,
    loadRecentPublishMs,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.NEEDS_APPROVAL);
  assert.equal(called, 0);
});

test("신규 채널이 승인되어도 일일 한도·최소 간격은 그대로 적용된다", () => {
  const now = 1_000 * HOUR;
  // 25건 모두 24h 내 → 일일 한도(25) 도달. 간격 10분 > 5분
  const history = Array.from({ length: 25 }, (_, i) => now - i * 10 * MIN);
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: history,
    approved: true,
    policy: DEFAULT_CHANNEL_POLICIES.tiktok,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, GUARD_REASON.DAILY_LIMIT);
});

test("신규 채널이 승인되고 한도·간격을 충족하면 통과한다(가드 자체는 중립)", () => {
  const now = 1_000 * HOUR;
  const r = evaluatePublishGuard({
    nowMs: now,
    recentPublishMs: [now - 10 * MIN],
    approved: true,
    policy: DEFAULT_CHANNEL_POLICIES.youtube,
  });
  assert.equal(r.allowed, true);
});

test("기존 채널(facebook/instagram)은 승인 없이 발행 가능하다(회귀 방지)", () => {
  for (const ch of ["facebook", "instagram"]) {
    const p = DEFAULT_CHANNEL_POLICIES[ch];
    assert.equal(p.requiresApproval, false, `${ch} 승인 불필요 유지`);
    const r = evaluatePublishGuard({
      nowMs: 1_000 * HOUR,
      recentPublishMs: [],
      approved: false,
      policy: p,
    });
    assert.equal(r.allowed, true, `${ch} 통과`);
  }
});
