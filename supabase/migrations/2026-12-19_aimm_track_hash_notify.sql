-- ============================================================================
-- AI MIXMASTER 단독 웹앱 — 곡 단위 차감(track_hash) + 유료 출시 알림 신청(aimm_notify)
--   · aimm_runs.track_hash : 업로드 곡 지문(파일명+크기+길이+앞뒤 샘플 해시)
--       같은 회원이 같은 달에 같은 곡(track_hash)을 다시 렌더하면 사용 횟수를 추가 차감하지 않는다.
--   · aimm_jobs.track_hash : GPU 작업에도 같은 곡 지문을 저장해 로컬/GPU 어느 쪽이든 1곡 1회만 차감
--   · aimm_notify          : 유료 출시 알림 신청 이메일 (베타 종료 전 의향 리스트)
-- 재실행 안전. 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

alter table public.aimm_runs add column if not exists track_hash text;

create index if not exists aimm_runs_user_month_track_idx
  on public.aimm_runs (user_id, month, track_hash)
  where track_hash is not null;

comment on column public.aimm_runs.track_hash is
  '업로드 곡 지문 — 같은 달 같은 곡 재렌더/GPU 실행 무차감 판정';

alter table public.aimm_jobs add column if not exists track_hash text;

comment on column public.aimm_jobs.track_hash is
  '업로드 곡 지문 — GPU 작업의 곡 단위 차감 판정';

create table if not exists public.aimm_notify (
  id uuid primary key default gen_random_uuid(),
  email text not null check (char_length(email) between 3 and 320),
  user_id uuid references auth.users (id) on delete set null,
  source text not null default 'plan_tab' check (source in ('plan_tab', 'pricing_modal')),
  plan_interest text check (plan_interest is null or plan_interest in ('free', 'starter', 'pro')),
  created_at timestamptz not null default now()
);

create unique index if not exists aimm_notify_email_uidx on public.aimm_notify (lower(email));
create index if not exists aimm_notify_created_idx on public.aimm_notify (created_at desc);

comment on table public.aimm_notify is
  'AI MIXMASTER 유료 출시 알림 신청 이메일 (베타 종료 전 의향 리스트)';

alter table public.aimm_notify enable row level security;

grant select, insert, update, delete on public.aimm_notify to service_role;
grant usage, select on all sequences in schema public to service_role;
