# DESIGN.md — DIVOOST Website / SNS Platform

> 대상: divoost-website (정적 HTML/CSS/JS, 마케팅 페이지 + sns-platform). 출처: `css/` 의 `:root` 변수.
> 색상·폰트는 이 저장소 코드에서 추출한 값이다. 코드의 실제 토큰과 이 문서가 다르면 **코드가 우선**이며, 이 문서를 고친다.
> 신규 UI 작업의 기준이다. 요청받지 않은 기존 화면의 일괄 수정에는 쓰지 않는다.

## 1. Visual Theme & Atmosphere

- 밝은 배경 + 파랑 계열 단일 강조색. 짙은 슬레이트(`#0F172A`) 섹션으로 대비를 준다.
- 마케팅 페이지는 여백을 넉넉히, `sns-platform`(대시보드)은 정보 밀도를 높인다.
- 한국어 UI 기본. 모바일 우선, 터치 영역 44px 이상.

## 2. Color Palette & Roles

| 역할 | 값 | 용도 |
|---|---|---|
| Primary | `#3B82F6` | 주요 버튼, 링크 (`--color-primary`) |
| Primary dark | `#2563EB` | 호버/프레스 (`--color-primary-dark`) |
| Primary darker | `#1E40AF` | 강한 강조 (`--color-primary-darker`) |
| Primary light | `#60A5FA` | 배경 하이라이트 (`--color-primary-light`) |
| Text | `#0F172A` | 본문 (`--text-primary`) |
| Muted | `#64748B` | 보조 텍스트 |
| Border | `#E2E8F0` | 구분선 (`--border-color`) |
| Background | `#F8FAFC` | 페이지 배경 (`--bg-light`) |
| Surface | `#FFFFFF` | 카드 (`--bg-card`) |
| Dark | `#0F172A / #1E293B` | 어두운 섹션 (`--bg-dark`, `--bg-dark-alt`) |
| Accent yellow | `#FCD34D` | 소량 강조 (코드에서 빈번히 사용, 용도 확인 필요) |

- 코드 규칙은 `CLAUDE.md`를 따른다 (ES5 `var`, 4-space, single quote, camelCase, 한국어 UI).
- 새 색을 만들기 전에 위 `:root` 변수를 먼저 쓴다.

## 3. Typography Rules

- 본문: `'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` (`--font-body`)
- 제목: `'Poppins', 'Inter', sans-serif` (`--font-heading`)
- 한글 전용 폰트는 코드에서 확인되지 않음 — 확인이 필요하다.
- 크기: 제목 24~32px/700, 소제목 18px/600, 본문 14~16px/400, 캡션 12px.

## 4. Component Stylings

**Button**
- 높이 36px(기본) / 32px(작게). 라운드 8px. 좌우 패딩 16px.
- Primary: 채움 Primary 색, 글자 흰색.
- Secondary: 흰 배경 + Border 외곽선, 글자 Text.
- Danger: 삭제 확인 모달 안에서만 채움 스타일을 쓴다.
- 비활성: 불투명도 0.5, 커서 not-allowed.

**Input**
- 높이 36px, 라운드 8px, 외곽 Border.
- 포커스: 외곽 Primary + 3px Primary subtle 링.
- 오류: 외곽 Danger + 아래 12px 오류 문구.

**Card**
- 배경 Surface, 외곽 1px Border, 라운드 12px, 패딩 20px. 그림자 없음.

**Table (핵심 컴포넌트)**
- 헤더: 배경 Background, 13px/500, Muted.
- 행 높이 44px, 구분선 Border. 호버 시 Primary subtle.
- 숫자 열은 우측 정렬. 긴 텍스트는 말줄임 + 툴팁.
- 필터·검색은 표 위 한 줄에 둔다. 페이지당 기본 20행.

**Badge / Status**
- 라운드 999px, 패딩 2px 8px, 12px/500. 배경은 상태색의 10% 투명도, 글자는 상태색.

**Modal**
- 최대 폭 480px(폼은 640px). 라운드 16px. 배경 딤 `rgba(15,23,42,.4)`.
- 하단 우측: [취소] [확인] 순서.

## 5. Layout Principles

- 간격 단위: 4px 배수 (4, 8, 12, 16, 24, 32, 48).
- 사이드바 240px(접힘 64px) + 상단바 56px + 콘텐츠 최대 폭 1280px.
- 카드 간격 16px, 섹션 간격 32px.
- 정보 구조: 페이지 제목 → 요약 지표(KPI 카드 3~4개) → 필터 → 표.

## 6. Depth & Elevation

- 기본은 평면. 구분은 외곽선으로 한다.
- 그림자는 드롭다운·모달·토스트에만: `0 8px 24px rgba(15,23,42,.12)`.

## 7. Do's and Don'ts

Do
- 표와 숫자를 읽기 쉽게 만든다 (정렬, tabular-nums).
- 빈 상태·로딩·오류 상태를 모든 목록에 만든다.
- 파괴적 작업(삭제 등)은 확인 모달을 거친다.
- 라벨 텍스트는 번역 키로 분리한다. 문자열을 코드에 박지 않는다.

Don't
- 그라디언트, 네온, 글래스모피즘 금지.
- 이모지를 UI 아이콘으로 쓰지 않는다. 아이콘은 Lucide 1종으로 통일한다.
- 아래 팔레트 외 색을 새로 만들지 않는다.
- 텍스트 길이를 고정 폭에 맞추지 않는다. 베트남어·독일어는 한국어보다 길다.

## 8. Responsive Behavior

- 브레이크포인트: 640 / 1024 / 1280.
- 1024 미만: 사이드바는 햄버거 메뉴. 표는 가로 스크롤 또는 카드형으로 전환.
- 640 미만: 버튼 높이 44px(터치 영역), 모달은 전체 화면.

## 9. Agent Prompt Guide

빠른 참조
- Primary `#3B82F6` / hover `#2563EB` / 텍스트 `#0F172A` / 배경 `#F8FAFC`
- 제목 Poppins, 본문 Inter

프롬프트 예시
- "이 DESIGN.md를 따라 새 화면을 만들어줘. 기존 컴포넌트를 먼저 재사용해."
- "이 DESIGN.md 기준으로 이 화면의 색상·간격만 맞춰줘. 기능은 건드리지 마."
