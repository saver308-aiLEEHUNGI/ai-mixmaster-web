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
| OPTIONS/POST | `/api/pronounce-review` | 선택형 AI 정밀 교정(발음·독음/문맥 판정) — `resolveAuth` 필수(비로그인 401), CORS 허용 Origin `https://suno-pronounce-fixer.vercel.app`·`https://ai-mixmaster-web.vercel.app`만, `lang` ja/zh/en/es · `lines` 1~30줄 · 1줄 200자 · 전체 1,500자, 회원당 5회/분 + 하루 실패 20회 + 월 한도 free 5 / starter 50 / pro 150(작사와 별도, `aimm_pronounce_runs`·`aimm_reserve_pronounce`), Claude(claude-haiku-4-5-20251001) 주 → OpenAI(gpt-4o-mini) 백업, 실패 예약 행은 `charged=false`로 남겨 한도 우회 차단, 10줄씩 병렬 호출 후 items 병합, ja 의미 보존 검사(`jaKeepsText`), 가사 원문 비저장(언어·줄·글자 수만 기록) |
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
- `aimm_pronounce_runs` — 선택형 AI 정밀 교정(발음·독음) 사용 기록(언어·줄 수·글자 수·공급자만, 원문 비저장) + `aimm_reserve_pronounce` 원자적 예약 RPC (`2026-12-22_aimm_pronounce_runs.sql`, `2026-12-22_aimm_pronounce_fail_cap.sql` — 하루 실패 20회 상한)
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
