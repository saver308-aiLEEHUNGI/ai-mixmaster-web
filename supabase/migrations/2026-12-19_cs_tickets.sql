-- ============================================================================
-- 2026-12-19 · CS 질의응답 · 정책의견 · 방향제시 접수 / 관리자 답변 (공용)
--
-- 대상: Supabase 프로젝트 yakvluktnfudwmzmpiss
--   AI MIXMASTER(ai-mixmaster-web) 와 K-AI MUSIC(k-aimusic-web) 이 함께 쓰는
--   공용 테이블 public.cs_tickets 하나만 만든다. 기존 테이블은 건드리지 않는다.
-- 실행: Supabase SQL Editor 또는 Management API(database/query)에서 1회.
--       재실행해도 안전(idempotent).
--
--   · app_name   : 'ai-mixmaster' | 'k-aimusic'
--   · category   : 'qa' = 이용 문의(Q&A) / 'policy' = 정책 의견 · 방향 제시 / 'bug' = 오류 · 결제 문의
--   · status     : 'open' | 'answered' | 'closed'
--   · 작성·조회·답변은 두 웹앱의 서버 API(Service Role)가 담당하고,
--     아래 RLS 는 브라우저가 anon key 로 직접 접근하더라도
--     본인 티켓 외에는 보이지 않게 하는 2차 방어선이다.
-- ============================================================================

create extension if not exists pgcrypto;

create table if not exists public.cs_tickets (
  id uuid primary key default gen_random_uuid(),
  app_name text not null
    check (app_name in ('ai-mixmaster', 'k-aimusic')),
  user_id uuid references auth.users (id) on delete set null,
  user_email text not null
    check (char_length(user_email) between 3 and 320),
  category text not null
    check (category in ('qa', 'policy', 'bug')),
  title text not null
    check (char_length(title) between 1 and 200),
  content text not null
    check (char_length(content) between 1 and 5000),
  status text not null default 'open'
    check (status in ('open', 'answered', 'closed')),
  admin_reply text,
  replied_at timestamptz,
  reported_to_owner boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists cs_tickets_user_idx
  on public.cs_tickets (user_id, created_at desc);
create index if not exists cs_tickets_app_idx
  on public.cs_tickets (app_name, created_at desc);
create index if not exists cs_tickets_status_idx
  on public.cs_tickets (status, created_at desc);
create index if not exists cs_tickets_category_idx
  on public.cs_tickets (category, created_at desc);

comment on table public.cs_tickets is
  'AI MIXMASTER · K-AI MUSIC 공용 CS 질의응답 · 정책의견 · 방향제시 접수 및 관리자 답변';
comment on column public.cs_tickets.app_name is '접수 앱: ai-mixmaster | k-aimusic';
comment on column public.cs_tickets.category is 'qa=이용 문의(Q&A), policy=정책 의견·방향 제시, bug=오류·결제 문의';
comment on column public.cs_tickets.status is 'open=미답변, answered=답변완료, closed=종료';
comment on column public.cs_tickets.admin_reply is '관리자 답변 본문';
comment on column public.cs_tickets.replied_at is '관리자 답변 작성 시각';
comment on column public.cs_tickets.reported_to_owner is '대표(운영자) 보고 여부 표시';

-- ------------------------------------------------------------------ grants ----
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on public.cs_tickets to service_role;
grant usage, select on all sequences in schema public to service_role;
alter default privileges in schema public
  grant select, insert, update, delete on tables to service_role;

-- 브라우저가 anon key + 로그인 토큰으로 직접(PostgREST) 접근할 때의 최소 권한.
-- (쓰기·답변은 서버 Service Role API 가 담당한다.)
grant select, insert on public.cs_tickets to authenticated;

-- --------------------------------------------------------------------- RLS ----
alter table public.cs_tickets enable row level security;

-- 조회: 본인 티켓 또는 관리자(users.role = 'admin' 또는 saver308@gmail.com)
drop policy if exists cs_tickets_select_own_or_admin on public.cs_tickets;
create policy cs_tickets_select_own_or_admin on public.cs_tickets
  for select
  to authenticated
  using (
    auth.uid() = user_id
    or public.is_admin()
    or lower(coalesce(auth.jwt() ->> 'email', '')) = 'saver308@gmail.com'
  );

-- 작성: 로그인 본인 명의로만, 본인 이메일과 일치할 때만
drop policy if exists cs_tickets_insert_own on public.cs_tickets;
create policy cs_tickets_insert_own on public.cs_tickets
  for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and lower(coalesce(auth.jwt() ->> 'email', '')) = lower(user_email)
  );

-- 수정(답변 작성·상태 변경): 관리자만
drop policy if exists cs_tickets_update_admin on public.cs_tickets;
create policy cs_tickets_update_admin on public.cs_tickets
  for update
  to authenticated
  using (
    public.is_admin()
    or lower(coalesce(auth.jwt() ->> 'email', '')) = 'saver308@gmail.com'
  )
  with check (
    public.is_admin()
    or lower(coalesce(auth.jwt() ->> 'email', '')) = 'saver308@gmail.com'
  );

-- 삭제: 관리자만 (테스트 데이터 정리는 Service Role 로 수행)
drop policy if exists cs_tickets_delete_admin on public.cs_tickets;
create policy cs_tickets_delete_admin on public.cs_tickets
  for delete
  to authenticated
  using (
    public.is_admin()
    or lower(coalesce(auth.jwt() ->> 'email', '')) = 'saver308@gmail.com'
  );
