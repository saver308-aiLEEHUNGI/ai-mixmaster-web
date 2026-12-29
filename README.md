# AI MIX MASTERING — 단독 공개 웹앱

K-AI MUSIC 에서 완전히 분리된 **AI MIX MASTERING 단독 웹앱**입니다.
Next.js 16 (App Router) + Supabase Auth + Cloudflare R2 + Modal GPU(`kaim-audio-engine`) 로 동작합니다.

- 화면·문구·요금제·설문 로직: 최신 피클 미니앱 `mini-apps/mastering-pro` 기준 (5개국어 ko/en/ja/zh/es, 스탠다드/전문가 2모드, 1~4단계)
- 무료 오픈 베타: **2026-12-16 ~ 2027-02-28 · 월 5곡 · 전 기능 무료**
- 요금제(베타 후): Free $0 월 2곡(16-bit) / Starter ₩6,900·$4.90 월 30곡(매월 1일 초기화) / Pro ₩12,900·$9.90 월 80곡 (매월 1일 초기화)

## 화면

| 경로 | 설명 |
|---|---|
| `/` | AI MIX MASTERING 본체 (`public/app.html`, `next.config.ts` rewrite) |
| `/reset-password` | Supabase 비밀번호 재설정 메일 링크 → 새 비밀번호 설정 |
| `/admin`, `/survey-stats` | 관리자(`saver308@gmail.com`) 전용 유료 전환 설문 집계 (회원 화면에는 노출되지 않음) |

## API

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/client-config` | Supabase URL·anon key (브라우저 인증용 공개 값) |
| GET | `/api/load` | 무료 베타 정보 · GPU 황금 밸런스 프리셋 |
| GET | `/api/me` | 로그인 회원 · 이번 달 사용량 · 누적 사용 · 설문 게이트 상태 |
| GET/POST | `/api/survey` | 회원 본인 응답 상태 / 1인 1회 응답 저장 (집계 비노출) |
| POST | `/api/job` | GPU 작업 생성 + R2 입력 **presigned PUT** 발급 (로그인·한도·설문 게이트 검사) |
| POST | `/api/dispatch` | R2 입력 WAV 헤더 확인 → Modal GPU `/process` 전달 (황금 밸런스 프리셋, 결과는 R2 presigned PUT) |
| GET/POST | `/api/status` | R2 결과 파일 확인 → Modal `/analyze` 리포트 → 6시간 다운로드 URL |
| GET | `/api/songs` | 이번 달 사용량(quota) |
| GET | `/api/engine` | Modal `/health` 프록시 |
| POST | `/api/run/local/authorize` | 브라우저 렌더 시작 전 서버 사전 허가 (설문 게이트·월 한도·같은 곡 무료 재렌더·bypass·플랜 기능 권한) — 통과 시 1회용 렌더 허가 티켓(`aimm_render_tickets`, 30분) 발급, 최근 1시간 미완료 티켓 10개 이상이면 429 `too_many_pending_renders`(관리자 제외) |
| POST | `/api/run/local` | 브라우저(기기 안) 렌더 1회 완료 기록 (한도·게이트 서버 강제) — `ticket` 대조·소비(403 `invalid_render_ticket`·409 `ticket_already_used`·400 `ticket_track_mismatch`·403 `plan_locked`), 멱등 run_id·proof_hash·무료 재렌더 집계 |
| POST | `/api/account/delete` | 본인 계정 삭제 (auth.users 삭제 → aimm_* cascade) |
| GET/POST/OPTIONS | `/api/pronounce-review` | **종료(410 Gone)** — Suno 발음 교정기 서비스 종료(2026-12-22)로 항상 `410` `{ ok: false, error: "discontinued" }`를 즉시 반환한다. 외부 AI 호출 없음(기존 라우트·구독 정리). `aimm_pronounce_runs` 테이블·함수는 데이터 보존을 위해 DROP하지 않는다 |
| GET/POST/PATCH | `/api/cs` | 공용 CS 접수함(`public.cs_tickets`, `app_name='ai-mixmaster'`) — POST 접수 직후 5개국어 AI 응답(`src/lib/cs-ai.ts`, gpt-4o-mini 우선→claude-haiku-4-5 백업): 일반 Q&A는 `🤖 AI 자동응답` 완결 답변(`answered`·`reported_to_owner=true`), bug·policy·결제·환불 민원 Q&A는 `🤖 AI 1차 접수 안내`(`open`·`reported_to_owner=false` 유지 → 4시간 CS 감시가 대표 보고). AI 실패·타임아웃 시에도 접수는 정상 성공(`open`) |
| GET | `/api/admin/survey-summary` | 관리자 전용 설문 집계 (일반 회원 403 `admin_only`) |

## 설문 게이트 규칙

- 로그인 회원이 **누적 2회 실행 완료** 뒤 **3번째 실행 시도** 시 1회 응답 모달
- 찬성 → Starter / Pro 중 **단일 선택 필수** + 이유 1개 이상
- 반대 → 반대 이유 3가지 중 1개 이상 선택
- 응답은 `aimm_surveys` (회원 1인 1회). 회원 API 는 본인 응답 여부만 내려주고, 집계는 `/admin`·`/survey-stats`(관리자)에서만 확인

## DB (Supabase 프로젝트 `yakvluktnfudwmzmpiss`)

`supabase/migrations/2026-12-18_ai_mixmaster_standalone.sql`

- `aimm_jobs` — GPU 작업(R2 입력/결과 키, Modal 상태, `/analyze` JSONB)
- `aimm_runs` — 실행 기록(`kind` gpu/local · `month` KST) → 월 5곡 한도·누적 2회 게이트
- `aimm_surveys` — 유료 전환 의향 설문 (user_id unique)
- `aimm_pronounce_runs` — (종료된 기능의 기록 테이블, 데이터 보존용·DROP 안 함) 선택형 AI 정밀 교정(발음·독음) 사용 기록 + `aimm_reserve_pronounce` 원자적 예약 RPC (`2026-12-22_aimm_pronounce_runs.sql`, `2026-12-22_aimm_pronounce_fail_cap.sql`)
- `aimm_render_tickets` — 1회용 렌더 허가 티켓(authorize 발급 → run/local 소비, 30분 만료 · `2026-12-21_aimm_render_tickets.sql`)
- `cs_tickets` — AI MIX MASTERING · K-AI MUSIC 공용 CS 질의응답·정책의견·오류 접수 및 답변 (`2026-12-19_cs_tickets.sql`)
- 유료 기능·티켓 공통 규칙은 `src/lib/plan-features.ts`
- 모두 RLS 활성(정책 없음 = 클라이언트 직접 접근 불가), 서버 `service_role` 만 접근

## 환경변수

`.env.example` 참고. Vercel 프로덕션/프리뷰에 모두 등록.

## 개발

```bash
npm install
cp .env.example .env.local   # 값 채우기
npm run dev
npm run build && npm run start
```

## 배포 시 확인

1. Vercel 프로덕션 도메인을 Supabase **Authentication → URL Configuration → Redirect URLs** 에 추가 (`https://<domain>/**`) — 기존 `k-aimusic.vercel.app` 설정은 유지
2. Cloudflare R2 버킷 `kaim-audio` **CORS AllowedOrigins** 에 새 프로덕션 도메인 추가
3. 브라우저에서 이메일 회원가입 → 확인 메일 → 로그인 → 비밀번호 찾기 → GPU 실행 1곡 확인

## 2026-12-29 PWA 앱 아이콘·매니페스트 (안드로이드 홈 화면 단독 앱 설치)

- **`public/manifest.json`** — `id: "/"` · `name: "AI MIX MASTERING"` · `short_name: "AI MIX"` · `start_url: "/"` · `scope: "/"` · `display: "standalone"` · `background_color: "#090a0d"` · `theme_color: "#0a0b0e"` · `icons`(192/512 `any`+`maskable` 동일 파일, `icon.svg`).
- **고정 규칙(바꾸지 말 것)**: 배포 후 `id`·`start_url`·`scope`·아이콘 경로(`/icons/icon-192.png`, `/icons/icon-512.png`)를 바꾸면 크롬이 설치된 앱을 다른 앱으로 인식해 아이콘이 새로 생기거나 모양이 달라진다. 아이콘을 바꿀 때도 같은 파일명을 덮어쓴다.
- **아이콘 파일**: `public/icons/icon-512.png`(512) · `icon-192.png`(192) · `apple-touch-icon.png`(180, RGB) · `favicon-32.png`(32) · `icon.svg`(벡터 원본). 1024 마스터 → LANCZOS 축소, 배경 풀블리드, 로고는 중앙 70% 안전영역 안(원형 마스크 대비 확인). 제작 스크립트: `verify/pwa-icons-20261229/build_icons.py`(SVG → Chromium 1024 렌더 → Pillow). 색은 앱 테마(다크 `#090a0d`/`#1b2334` + 골드 `#e2b76a`/`#f7dcab`, 포인트 시안 `#5fd8e8`) 그대로.
- **`<head>` 연결**: `/` 로 서빙되는 `public/app.html`(rewrite)에 `manifest`·`icons`·`apple-touch-icon`·`apple-mobile-web-app-*`·`mobile-web-app-capable`·`theme-color` 삽입. 나머지 Next 라우트는 `src/app/layout.tsx`의 `metadata`(manifest/icons/appleWebApp) + `viewport`(themeColor) 로 동일 연결.
- **캐시 헤더**(`next.config.ts`): `/manifest.json` → `Cache-Control: public, max-age=0, must-revalidate` + `Content-Type: application/manifest+json; charset=utf-8`, `/icons/:path*` → `public, max-age=86400`.
- 설치: 안드로이드 크롬에서 `https://ai-mixmaster-web.vercel.app` 열고 메뉴 → 「앱 설치」(또는 「홈 화면에 추가」). 네이버 앱 내 '홈 화면에 추가'가 아니라 크롬 설치를 써야 N 딱지 없는 단독 아이콘이 된다. 서비스 워커는 설치 필수 조건이 아니므로(Chrome 108+) 추가하지 않았다.
