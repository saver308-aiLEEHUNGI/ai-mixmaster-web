-- ============================================================================
-- AI MIXMASTER 단독 웹앱 (projects/ai-mixmaster-web) 전용 테이블
-- K-AI MUSIC 테이블(songs·studio_jobs·beta_surveys 등)은 건드리지 않는다.
--   · aimm_jobs    : GPU 작업(R2 입력/결과 키, Modal 상태, /analyze 리포트)
--   · aimm_runs    : 실행 기록 (월 5곡 무료 베타 한도 · 누적 2회 설문 게이트)
--   · aimm_surveys : 유료 전환 의향 설문 (회원 1인 1회 · 관리자만 집계)
-- 재실행 안전.
-- ============================================================================

create extension if not exists pgcrypto;

create table if not exists public.aimm_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  filename text not null,
  name text,
  file_size_bytes bigint not null check (file_size_bytes > 0),
  input_key text not null,
  result_key text not null,
  bit_depth smallint not null default 24 check (bit_depth in (16, 24)),
  sample_rate integer not null default 48000 check (sample_rate in (44100, 48000)),
  status text not null default 'created'
    check (status in ('created', 'dispatching', 'processing', 'done', 'failed')),
  engine text,
  dispatch_started_at timestamptz,
  dispatched_at timestamptz,
  dispatch_attempts integer not null default 0,
  analyze_tries integer not null default 0,
  analysis jsonb,
  error text,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists aimm_jobs_user_idx on public.aimm_jobs (user_id, created_at desc);
create index if not exists aimm_jobs_status_idx on public.aimm_jobs (status);

create or replace function public.aimm_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists aimm_jobs_touch on public.aimm_jobs;
create trigger aimm_jobs_touch before update on public.aimm_jobs
  for each row execute function public.aimm_touch_updated_at();

create table if not exists public.aimm_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  job_id uuid unique references public.aimm_jobs (id) on delete set null,
  kind text not null check (kind in ('gpu', 'local')),
  month text not null check (month ~ '^\d{4}-\d{2}$'),
  created_at timestamptz not null default now()
);

create index if not exists aimm_runs_user_month_idx on public.aimm_runs (user_id, month);
create index if not exists aimm_runs_user_idx on public.aimm_runs (user_id, created_at desc);

create table if not exists public.aimm_surveys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  willing boolean not null,
  plan_choice text check (plan_choice is null or plan_choice in ('starter', 'pro')),
  reasons text[] not null default '{}'::text[],
  comment text check (comment is null or char_length(comment) <= 300),
  usage_count integer not null default 0 check (usage_count >= 0),
  created_at timestamptz not null default now(),
  constraint aimm_survey_plan_valid check (not willing or plan_choice in ('starter', 'pro')),
  constraint aimm_survey_reasons_valid check (
    reasons <@ (
      case
        when willing then array['quality', 'distribution', 'price_value']::text[]
        else array['no_difference', 'free_alternative', 'rare_use_cost']::text[]
      end
    )
  )
);

create index if not exists aimm_surveys_created_idx on public.aimm_surveys (created_at desc);
create index if not exists aimm_surveys_willing_idx on public.aimm_surveys (willing);

alter table public.aimm_jobs enable row level security;
alter table public.aimm_runs enable row level security;
alter table public.aimm_surveys enable row level security;

grant select, insert, update, delete on public.aimm_jobs to service_role;
grant select, insert, update, delete on public.aimm_runs to service_role;
grant select, insert, update, delete on public.aimm_surveys to service_role;
grant usage, select on all sequences in schema public to service_role;

comment on table public.aimm_jobs is 'AI MIXMASTER 단독 웹 GPU 작업 (R2 입력/결과 키·Modal 상태·/analyze 리포트)';
comment on table public.aimm_runs is 'AI MIXMASTER 실행 기록 (월 5곡 무료 베타 한도·누적 2회 설문 게이트)';
comment on table public.aimm_surveys is 'AI MIXMASTER 유료 전환 의향 설문 (회원 1인 1회·관리자만 집계 조회)';
