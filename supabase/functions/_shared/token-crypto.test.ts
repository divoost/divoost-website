// token-crypto 테스트 (AES-256-GCM 암/복호화).
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/token-crypto.test.ts
// Web Crypto(crypto.subtle), btoa/atob는 node v22 전역에 존재하므로 Deno 없이 동작.
// Deno 배포에는 포함되지 않는다(node:test import).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { encryptToken, decryptToken } from "./token-crypto.ts";

// base64 32바이트(256비트) 키 생성 헬퍼
function makeKeyB64(): string {
  return randomBytes(32).toString("base64");
}

const KEY = makeKeyB64();

test("암호화 후 복호화하면 원문을 그대로 반환한다", async () => {
  const plain = "EAAB_facebook_long_lived_token_1234567890";
  const stored = await encryptToken(plain, KEY);
  assert.equal(await decryptToken(stored, KEY), plain);
});

test("빈 문자열 토큰도 왕복이 보존된다", async () => {
  const stored = await encryptToken("", KEY);
  assert.equal(await decryptToken(stored, KEY), "");
});

test("유니코드(한글/이모지) 토큰도 왕복이 보존된다", async () => {
  const plain = "토큰-값-😀-テスト";
  const stored = await encryptToken(plain, KEY);
  assert.equal(await decryptToken(stored, KEY), plain);
});

test("저장 형식은 'base64iv.base64cipher'이며 점이 정확히 1개다", async () => {
  const stored = await encryptToken("abc", KEY);
  assert.equal(stored.split(".").length, 2);
});

test("같은 평문이라도 매번 IV가 달라 암호문이 서로 다르다", async () => {
  const a = await encryptToken("same-token", KEY);
  const b = await encryptToken("same-token", KEY);
  assert.notEqual(a, b);
});

test("키가 빈 문자열이면 암호화가 거부된다", async () => {
  await assert.rejects(() => encryptToken("x", ""), /TOKEN_ENC_KEY 미설정/);
});

test("키가 빈 문자열이면 복호화가 거부된다", async () => {
  const stored = await encryptToken("x", KEY);
  await assert.rejects(() => decryptToken(stored, ""), /TOKEN_ENC_KEY 미설정/);
});

test("키 길이가 32바이트가 아니면 거부된다", async () => {
  const shortKey = randomBytes(16).toString("base64");
  await assert.rejects(() => encryptToken("x", shortKey), /32바이트/);
});

test("점(.)이 없는 암호문은 형식 오류로 거부된다", async () => {
  await assert.rejects(() => decryptToken("형식이틀린문자열", KEY), /형식 오류/);
});

test("다른 키로 복호화하면 인증에 실패해 거부된다", async () => {
  const stored = await encryptToken("secret", KEY);
  const otherKey = makeKeyB64();
  await assert.rejects(() => decryptToken(stored, otherKey));
});

test("암호문이 변조되면 GCM 인증 실패로 거부된다", async () => {
  const stored = await encryptToken("secret", KEY);
  const dot = stored.indexOf(".");
  const iv = stored.slice(0, dot);
  const cipher = stored.slice(dot + 1);
  // 암호문 마지막 글자 1개를 바꿔 변조
  const tampered = iv + "." + cipher.slice(0, -1) + (cipher.slice(-1) === "A" ? "B" : "A");
  await assert.rejects(() => decryptToken(tampered, KEY));
});
