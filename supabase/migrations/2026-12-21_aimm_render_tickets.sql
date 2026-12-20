-- ============================================================================
-- AI MIX MASTERING — 1회용 렌더 허가 티켓 (authorize → recordLocalRun 연결)
--   · POST /api/run/local/authorize 가 사전 허가 통과 시 1행 발급(30분 유효)
--   · POST /api/run/local 이 티켓을 대조(소유자·만료·곡 지문·유료 기능·중복 사용) 후
--       정상 기록 시 status='used', used_at, run_id 로 소비한다
--   · 같은 사용자가 최근 1시간 안에 발급만 되고 쓰이지 않은 티켓이 10개 이상이면
--       authorize 가 429 too_many_pending_renders 로 잠시 차단(관리자 제외)
-- 재실행 안전. 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

create table if not exists public.aimm_render_tickets (
  id uuid primary key default gen_random_uuid(),
  ticket text not null unique,
  user_id uuid not null references auth.users (id) on delete cascade,
  track_hash text,
  bypass boolean not null default false,
  plan_features jsonb not null default '[]'::jsonb,
  status text not null default 'issued' check (status in ('issued', 'used', 'expired')),
  expires_at timestamptz not null,
  used_at timestamptz,
  run_id text,
  created_at timestamptz not null default now()
);

create index if not exists aimm_render_tickets_user_status_created_idx
  on public.aimm_render_tickets (user_id, status, created_at desc);

create index if not exists aimm_render_tickets_user_created_idx
  on public.aimm_render_tickets (user_id, created_at desc);

alter table public.aimm_render_tickets enable row level security;
grant select, insert, update, delete on public.aimm_render_tickets to service_role;

comment on table public.aimm_render_tickets is 'AI MIX MASTERING 1회용 렌더 허가 티켓 (authorize 발급 → run/local 소비)';
comment on column public.aimm_render_tickets.ticket is '1회용 티켓 문자열 (rt_… base64url)';
comment on column public.aimm_render_tickets.track_hash is '허가 시점 곡 지문 — 기록 요청의 track_hash 와 다르면 400 ticket_track_mismatch';
comment on column public.aimm_render_tickets.bypass is '원본 유지(bypass) 허가 여부 — 기록 시 서버가 이 값을 따른다';
comment on column public.aimm_render_tickets.plan_features is '허가 시점 유료 기능 목록 — 기록 시 서버 기준(beta+plan)으로 다시 대조';
comment on column public.aimm_render_tickets.status is 'issued=발급됨(미사용) / used=기록에 사용됨 / expired=만료';
comment on column public.aimm_render_tickets.expires_at is '티켓 유효기한 (발급 + 30분)';
comment on column public.aimm_render_tickets.used_at is '기록에 소비된 시각';
comment on column public.aimm_render_tickets.run_id is '소비한 렌더 작업의 멱등 키 (aimm_runs.run_id)';
