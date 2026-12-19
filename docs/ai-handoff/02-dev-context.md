# 개발 컨텍스트 (코드 구조·컨벤션·현재 상태·다음 단계)

## 1. 저장소 구조 (핵심만)
```
divoost-website/
├── sns-platform/              # SNS 자동화 메인 (순수 HTML/CSS/JS)
│   ├── js/                    # auth-guard, ai-gateway, email-service 등
│   ├── pages/                 # create, ai-writer, publish, billing, shorts 등
│   └── admin/                 # 관리자 콘솔
├── supabase/functions/        # Edge Functions (Deno + TS)
│   ├── _shared/               # cors, ai-models, providers, social-publish,
│   │                          #   token-crypto, publish-guard, shorts-job(신규)
│   ├── ai-generate-image/ · ai-generate-video/ · ai-generate-text/
│   ├── publish-scheduled/     # 예약 발행 크론 워커
│   └── shorts-dispatch/       # 숏폼 작업큐 디스패치(신규)
├── docs/                      # 스키마·가이드·지시서
└── CLAUDE.md                  # 개발 헌법 (전체 규칙 원문)
```

## 2. 컨벤션 (반드시 일치)
| 항목 | 규칙 |
|---|---|
| HTML/JS | **ES5 호환** (`var`, function 선언, prototype). 모던 코드는 page-local |
| Edge Functions | Deno + TS. URL import (`https://deno.land/std...`), `Deno.env.get(...)` |
| 함수/변수 | **camelCase** |
| 파일명 | **kebab-case** (`publish-guard.ts`) |
| DB 컬럼 | **snake_case** (`user_id`, `scheduled_at`) |
| 들여쓰기 | Edge Functions 실제 코드 = **2-space** (CLAUDE.md는 4-space로 적혀 있으나 인접 파일 우선) |
| 따옴표 | double quote (Edge Functions 기준) |
| UI 텍스트·주석 | **한국어** |

## 3. 테스트 환경 ⚠️ (중요)
- **정식 테스트 러너 없음** — `package.json`에 test 스크립트 없고 테스트 파일 거의 없음.
- 현재 방식: **node v22 내장** 사용 (신규 의존성 0)
  ```bash
  node --experimental-strip-types --test supabase/functions/_shared/<name>.test.ts
  ```
- **Deno 전용 코드(URL import)는 로컬 실행 불가** — 구문만 `node --experimental-strip-types --check <file>` 로 검증. 실동작은 Supabase 배포 후 확인.
- 정식 러너(Vitest/Deno test) 도입은 **마스터 결정 사항** — 임의 추가 금지.

## 4. 현재 작업: 숏폼 팩토리 활성화 (지시서 = docs/shorts-factory-activation-plan.md)

### 완료 (P1 안전 핵심 + A·B) ✅
**계정밴 방지 발행 가드** — 다채널 자동 발행 시 플랫폼 스팸 탐지로 계정이 정지되는 것 방지.
- `supabase/functions/_shared/publish-guard.ts` — 순수 판정 로직(DB·네트워크 無)
  - 검사: ①승인 큐 ②일일 한도(24h rolling) ③최소 간격
  - `evaluatePublishGuard(input) → { allowed, reason?, retryAfterMs? }`
  - `evaluatePublishGuardWithHistory(input)` — 이력 조회 함수 주입형. **조회 실패 시 이력 0건으로 통과시키지 않고 보류(fail-closed, `history_unavailable`)** + 오류 로그 기록
  - `DEFAULT_CHANNEL_POLICIES`: IG 25/24h(Meta 공식), 간격 5분(보수적 임의값)
- `publish-guard.test.ts` — 17케이스(엣지·비동기 실패 포함) 전부 통과
- `publish-scheduled/index.ts` — 각 채널 발행 직전 가드 호출. 보류 시 시도 소모 없이 다음 크론 재시도.
  - 발행 이력은 기존 컬럼만 사용(최근 24h published의 `updated_at` 근사)
  - **A(관측성)**: 보류 시 `publish_guard_hold` 구조화 로그(user_id 앞 8자만), 요청 종료 시 `publish_scheduled_summary`(processed/held) 로그
- **B(UI 안내)**: `sns-platform/pages/shorts.html`에 채널당 24h 25회·최소 5분 간격 및 자동 보류 안내 표시

### 알려진 한계 (Kimi가 건드릴 때 주의)
- 발행 시각을 `updated_at`으로 근사 — `published_at` 컬럼 없음(스키마 변경은 마스터 승인).
- 부분 성공 후 재시도 시 이미 published된 채널 중복 가능성 = **기존 코드의 문제**(가드와 무관, 범위 밖).
  - FB 성공·IG 실패/보류 시 글이 `published`가 아니게 되어, 성공한 FB 발행도 24h 한도·간격 집계에서 빠짐. 후속 과제.
- 승인 큐(`approved`)는 구조만 연결, 실작동 X(승인 테이블 없음, P5).
- `node --experimental-strip-types --check`는 `.ts`를 JS로 파싱해 `as const` 등에서 실패함 → `--test` 실행 또는 타입 제거 후 구문 검증 사용.

### 완료 (P2 작업큐 연결, main 통합) ✅
**shorts.html 데모 → 작업큐 스켈레톤** — 실호출 자리만 만들고 키 없으면 held(비용 0).
- `supabase/functions/_shared/shorts-job.ts` — 순수 판정 로직(DB·네트워크 無)
  - 입력 검증(제목/대본/모델/화멸비/초수) + held/queued 판정 + 상태 머신(queued→generating→succeeded|failed)
  - held 3종: 공급자 키 없음(503) / 크레딧 부족(402) / 프리미엄 모델(403) — 전부 재시도 가능
- `shorts-job.test.ts` — 21케이스(검증·held 판정·HTTP 매핑·상태 머신·경계값) 전부 통과
- `supabase/functions/shorts-dispatch/index.ts` — Edge Function(POST 등록 202 / GET 상태 평)
  - JWT 인증 → 검증 → 잔액/요금제 확인(조회 실패 시 fail-closed 500) → 판정 → 메모리 저장소 등록
  - **주의**: 작업 저장소는 격리 인스턴스 메모리(코드 내 주석). DB 영속화는 P3/P5에서 스키마 승인 후
- `sns-platform/pages/shorts.html` — 작업큐 등록 UI(모델 선택·예상 비용·상태 표시) 연결
- ⚠️ 한계: 실제 렌더 호출은 P3(비용 게이트)에서 연결. 날조·가짜 성공 없음

## 5. 다음 단계 (비용·게이트 표시)
| 단계 | 내용 | 비용 | 게이트 |
|---|---|---|---|
| P0 | 가드·디스패치 Supabase 배포·실동작 검증 | 0 | 마스터 직접 |
| ~~P2~~ | ✅ 머지됨 (PR #171) | 0 | — |
| P5(일부) | 승인 큐 실작동 | 0 | ⚠️ 운영DB 테이블 → 마스터 승인 |
| P3 | Replicate/Fal 영상키 실생성 | **발생** | ⚠️ 예산 승인 |
| P4 | TikTok/YouTube 등 채널 확장 | 0(코드) | ⚠️ SNS 앱 승인 선행 |

## 6. 머지 규칙
- 작업 브랜치에서 작업 → 마스터/Claude 검토 → 머지.
- 머지 전: 가능한 테스트 통과 확인(안 됐으면 "실행 미확인" 명시).
- 한 커밋 = 한 의도. 커밋 메시지 한국어 + 왜 변경했는지.
