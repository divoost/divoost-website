// social-publish 테스트 (서버측 FB/IG 발행).
// 러너 부재로 node v22 내장(TS strip-types)을 사용:
//   node --experimental-strip-types --test supabase/functions/_shared/social-publish.test.ts
// 전역 fetch를 모킹해 Graph API 호출을 가로챈다(실제 네트워크 호출 없음).
// Deno 배포에는 포함되지 않는다(node:test import).

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { publishFacebook, publishInstagram, type MediaItem } from "./social-publish.ts";

// ── fetch 모킹 유틸 ──
type Call = { url: string; init?: any };
let calls: Call[] = [];
let realFetch: typeof globalThis.fetch;

// URL 부분문자열 → 응답 본문 매핑으로 각 엔드포인트 응답을 지정
function installFetch(route: (url: string, init?: any) => any) {
  realFetch = globalThis.fetch;
  // @ts-ignore 테스트용 교체
  globalThis.fetch = async (url: any, init?: any) => {
    const u = String(url);
    calls.push({ url: u, init });
    const body = route(u, init);
    const resolved = body instanceof Error ? null : body;
    if (body instanceof Error) {
      // r.ok=false + error 바디로 fbFetch가 throw 하도록
      return { ok: false, status: 400, json: async () => ({ error: { message: body.message } }) } as any;
    }
    return { ok: true, status: 200, json: async () => resolved } as any;
  };
}

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  if (realFetch) globalThis.fetch = realFetch;
});

const TOKEN = "test_token";
const PAGE = "page_123";
const IG = "ig_123";

// ── Facebook ──
test("FB 텍스트 전용이면 /feed로 message를 발행한다", async () => {
  installFetch(() => ({ id: "fb_post_1" }));
  const r = await publishFacebook(PAGE, TOKEN, "안녕하세요", []);
  assert.equal(r.ok, true);
  assert.equal(r.postId, "fb_post_1");
  assert.match(calls[0].url, /\/page_123\/feed$/);
  assert.match(String(calls[0].init.body), /message=/);
});

test("FB 이미지 1장이면 /photos로 발행하고 post_id를 우선 사용한다", async () => {
  installFetch(() => ({ id: "photo_1", post_id: "fb_post_2" }));
  const media: MediaItem[] = [{ type: "image", url: "https://x/img.jpg" }];
  const r = await publishFacebook(PAGE, TOKEN, "cap", media);
  assert.equal(r.ok, true);
  assert.equal(r.postId, "fb_post_2"); // post_id 우선
  assert.match(calls[0].url, /\/photos$/);
});

test("FB 영상이면 graph-video 엔드포인트로 발행한다", async () => {
  installFetch(() => ({ id: "vid_1" }));
  const media: MediaItem[] = [{ type: "video", url: "https://x/v.mp4" }];
  const r = await publishFacebook(PAGE, TOKEN, "", media);
  assert.equal(r.ok, true);
  assert.match(calls[0].url, /graph-video\.facebook\.com/);
});

test("FB 이미지 여러 장이면 각 사진을 미발행 생성 후 feed에 첨부한다", async () => {
  installFetch((u) => {
    if (/\/photos$/.test(u)) return { id: "mfbid_" + calls.length };
    return { id: "fb_album_1" }; // /feed
  });
  const media: MediaItem[] = [
    { type: "image", url: "https://x/1.jpg" },
    { type: "image", url: "https://x/2.jpg" },
  ];
  const r = await publishFacebook(PAGE, TOKEN, "앨범", media);
  assert.equal(r.ok, true);
  // photos 2회 + feed 1회 = 3회
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /\/feed$/);
  assert.match(String(calls[2].init.body), /attached_media/);
});

test("FB Graph API가 error를 반환하면 예외를 던진다", async () => {
  installFetch(() => new Error("Invalid OAuth token"));
  await assert.rejects(() => publishFacebook(PAGE, TOKEN, "x", []), /Invalid OAuth token/);
});

// ── Instagram ──
test("IG는 미디어가 없으면 ok:false를 반환한다", async () => {
  installFetch(() => ({}));
  const r = await publishInstagram(IG, TOKEN, "글만", []);
  assert.equal(r.ok, false);
  assert.match(r.message, /이미지 또는 영상/);
  assert.equal(calls.length, 0); // 네트워크 호출 없음
});

test("IG 이미지면 컨테이너 생성→FINISHED→media_publish 순으로 발행한다", async () => {
  installFetch((u) => {
    if (/\/media$/.test(u)) return { id: "creation_1" };
    if (/status_code/.test(u)) return { status_code: "FINISHED" };
    if (/media_publish$/.test(u)) return { id: "ig_post_1" };
    return {};
  });
  const media: MediaItem[] = [{ type: "image", url: "https://x/i.jpg" }];
  const r = await publishInstagram(IG, TOKEN, "cap", media);
  assert.equal(r.ok, true);
  assert.equal(r.postId, "ig_post_1");
  assert.match(calls[calls.length - 1].url, /media_publish$/);
});

test("IG 미디어 처리 상태가 ERROR면 ok:false로 중단한다", async () => {
  installFetch((u) => {
    if (/\/media$/.test(u)) return { id: "creation_2" };
    if (/status_code/.test(u)) return { status_code: "ERROR" };
    return {};
  });
  const media: MediaItem[] = [{ type: "image", url: "https://x/i.jpg" }];
  const r = await publishInstagram(IG, TOKEN, "cap", media);
  assert.equal(r.ok, false);
  assert.match(r.message, /ERROR/);
});

test("IG 영상이면 컨테이너를 REELS 타입으로 생성한다", async () => {
  installFetch((u) => {
    if (/\/media$/.test(u)) return { id: "creation_3" };
    if (/status_code/.test(u)) return { status_code: "FINISHED" };
    if (/media_publish$/.test(u)) return { id: "ig_post_3" };
    return {};
  });
  const media: MediaItem[] = [{ type: "video", url: "https://x/v.mp4" }];
  const r = await publishInstagram(IG, TOKEN, "cap", media);
  assert.equal(r.ok, true);
  const createCall = calls.find((c) => /\/media$/.test(c.url));
  assert.match(String(createCall!.init.body), /media_type=REELS/);
});
