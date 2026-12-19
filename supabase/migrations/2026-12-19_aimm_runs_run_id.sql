-- ============================================================================
-- AI MIXMASTER 단독 웹앱 — 브라우저 렌더 사용량 기록 멱등 키 (중복 차감 방지)
--   · aimm_runs.run_id : 클라이언트가 렌더 시작 시 만든 고유 작업키 (crypto.randomUUID 등)
--   · (user_id, run_id) 부분 유니크 인덱스 — 같은 회원이 같은 run_id 를 두 번 기록할 수 없다
-- 재실행 안전. 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

alter table public.aimm_runs add column if not exists run_id text;

create unique index if not exists aimm_runs_user_run_uidx
  on public.aimm_runs (user_id, run_id)
  where run_id is not null;

comment on column public.aimm_runs.run_id is '브라우저 렌더 멱등 키 — /api/run/local 재시도 시 중복 차감 방지';
