# DIVOOST 프로젝트 기획서

## 1. 제품
**DIVOOST SNS Platform** — SNS 자동화 + AI 콘텐츠 생성 플랫폼.

- 7개 SNS 채널 통합 자동 포스팅: Facebook / Instagram / TikTok / 네이버블로그 / 카페 / 샤오홍수 / 도우인
- 멀티 계정 지원
- AI 콘텐츠 생성 (이미지 / 영상 / 텍스트)
- 댓글 관리 + 인사이트 분석
- 예약 발행 (pg_cron 기반 크론 워커)

### 핵심 기능: AI 숏폼 팩토리
"아이디어 → 대본 → 영상 → 다채널 업로드" 파이프라인. 현재 ~70% 기구현.
미완 3곳: ①영상 렌더 키(비용) ②다채널 발행 확장(SNS 앱 승인) ③자동 연쇄 오케스트레이션(비용0).

## 2. 비즈니스 모델 (하이브리드)
- **구독제**: Free / Starter / Pro / Business / Enterprise
- **크레딧 충전**: 추가 사용량
- **AI 마진**: 회사가 마스터 API 키로 제공, 원가 × 1.7 판매

### 타깃 고객
1인 크리에이터, 소상공인 마케터, 광고 에이전시. 국내(메인) + 해외 한인/아시아권.

### 결제 (계획)
- 국내: 토스페이먼츠 + 카카오페이 + 네이버페이
- 해외: PayPal + Stripe

## 3. 아키텍처

### 프론트엔드
- **순수 HTML/CSS/JS** (빌드 도구 없음, GitHub Pages 호스팅)
- ES5 호환 작성 (`var`, function 선언) — 구버전 브라우저 호환
- 모바일 우선 + PWA

### 백엔드: Supabase
- Auth (JWT)
- PostgreSQL + RLS (본인 데이터만 접근)
- Edge Functions (Deno + TypeScript)
- Storage (미디어 버킷)

### 외부 API
Replicate / Fal.ai (영상·이미지) / OpenAI (텍스트) / Facebook Graph API / Resend.com (이메일)

> 모든 운영 환경값(URL·키·버킷명·App ID 등)은 보안상 이 문서에서 제외. 마스터가 환경변수로 별도 제공.

## 4. 수익/과금 흐름 (완성된 부분)
- Edge Function이 **회사 API 키**로 외부 AI 호출 (고객에게 키 노출 안 함)
- 크레딧 차감: `deduct_credits` RPC → 잔액 부족 시 402 → 실패 시 `grant_credits` 환불
- AI 사용 로그 기록

## 5. 진행 현황
### 완료 ✅
- DB 스키마 (plans, subscriptions, credits, ai_usage_logs, payments)
- Edge Functions (ai-generate-image/video/text, publish-scheduled 등)
- 고객 billing UI + 백엔드 프록시

### 진행 예정
- 실제 결제 연동 (토스/Stripe)
- 관리자 매출/마진 대시보드
- 숏폼 팩토리 자동 연쇄 (현재 작업 중)
