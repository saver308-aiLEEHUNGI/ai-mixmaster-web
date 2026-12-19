-- ============================================================================
-- AI MIXMASTER 단독 웹앱 — 무료 재렌더 월 10회 상한(곡 지문 track_hash) + 사용량 집계 분리
--   · aimm_runs.charged : 이 행이 실제로 곡 사용 횟수(1곡 차감)에 포함되는지 여부
--       - default true  → 기존 행·기존 코드와 100% 호환 (과거 기록은 모두 차감된 곡)
--       - 무료 재렌더 행(같은 달·같은 회원·같은 track_hash의 2회째~11회째)은 charged = false
--   · 곡당 월 최초 1회 차감(charged = true) + 무료 재렌더 10회(charged = false) = 총 11회까지 무차감
--   · 12회째부터는 새 곡처럼 1곡 차감(charged = true 행 추가)
--   · 월 사용량/누적 사용량 집계(usage.ts)는 charged = true 인 행만 센다
-- 재실행 안전. 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

alter table public.aimm_runs
  add column if not exists charged boolean not null default true;

comment on column public.aimm_runs.charged is
  '곡 사용 회차 차감 여부 — true=1곡 차감, false=같은 곡 무료 재렌더(곡당 월 10회 상한)';

create index if not exists aimm_runs_user_month_track_charged_idx
  on public.aimm_runs (user_id, month, track_hash, charged)
  where track_hash is not null;
