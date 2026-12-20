-- ============================================================================
-- AI MIXMASTER 단독 웹앱 — OpenAI 맞춤 작사 사용량 기록 (aimm_lyrics_runs)
--   · AI 맞춤 작사 성공 시 1건 기록, 월 한도(무료 2 / starter 30 / pro 80, 관리자 무제한)
--     집계에 사용한다.
--   · RLS: 본인 행 SELECT 허용, 서버(service_role)는 insert/select 전체 접근.
-- 재실행 안전. 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

create table if not exists public.aimm_lyrics_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  month text not null, -- 'YYYY-MM' (KST)
  genre text,
  mood text,
  lang text,
  theme text,
  model text default 'gpt-4o-mini',
  charged boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_aimm_lyrics_runs_user_month
  on public.aimm_lyrics_runs(user_id, month);

alter table public.aimm_lyrics_runs enable row level security;

-- 본인 사용량만 직접 조회 허용 (집계 자체는 서버 service_role 로 수행)
drop policy if exists aimm_lyrics_runs_select_own on public.aimm_lyrics_runs;
create policy aimm_lyrics_runs_select_own
  on public.aimm_lyrics_runs
  for select
  to authenticated
  using (auth.uid() = user_id);

grant select on public.aimm_lyrics_runs to authenticated;
grant select, insert, update, delete on public.aimm_lyrics_runs to service_role;
grant usage, select on all sequences in schema public to service_role;

comment on table public.aimm_lyrics_runs is
  'AI MIXMASTER OpenAI 맞춤 작사 실행 기록 (월 한도 2/30/80회, 관리자 무제한)';
comment on column public.aimm_lyrics_runs.month is 'KST 기준 YYYY-MM';
comment on column public.aimm_lyrics_runs.charged is '월 한도 차감 여부 (성공 기록은 true)';
