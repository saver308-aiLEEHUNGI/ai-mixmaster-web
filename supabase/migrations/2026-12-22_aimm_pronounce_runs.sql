-- ============================================================================
-- AI MIX MASTERING — 선택형 AI 정밀 교정(발음·독음) 사용량 기록 + 원자적 예약 RPC
--   1) aimm_pronounce_runs : AI 정밀 교정(발음·독음) 성공 시 1건 기록.
--        · 가사 원문(줄 텍스트)은 저장하지 않는다 — 언어·줄 수·글자 수만 저장.
--        · 월 한도(무료 5 / starter 50 / pro 150, 관리자 무제한)·
--          분당 상한(회원당 5회) 집계에만 사용한다. (AI 맞춤 작사와 별도 한도)
--   2) aimm_reserve_pronounce : 회원별 advisory lock 안에서 월 한도 + 분당 상한을
--        확인하고 성공 시 자리(행)를 먼저 예약한다. 실패 시 라우트가 그 행을 지운다.
--        실행 권한은 service_role 에만 준다.
--   · RLS 활성: 본인 행 SELECT만 허용, 서버(service_role)는 전체 접근.
--   · 기존 aimm_* / K-AI MUSIC 테이블·함수는 건드리지 않는 순수 추가 마이그레이션.
--   · 재실행 안전.
-- ============================================================================

create table if not exists public.aimm_pronounce_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  month text not null,               -- 'YYYY-MM' (KST)
  lang text not null,                -- 'ja' | 'zh' | 'en' | 'es'
  line_count integer not null default 0,
  char_count integer not null default 0,
  provider text,                     -- 실제 판정한 공급자 ('claude' | 'openai')
  model text,                        -- 실제 사용된 모델명
  fallback boolean not null default false,
  charged boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_aimm_pronounce_runs_user_month
  on public.aimm_pronounce_runs(user_id, month);
create index if not exists idx_aimm_pronounce_runs_user_created
  on public.aimm_pronounce_runs(user_id, created_at);

alter table public.aimm_pronounce_runs enable row level security;

drop policy if exists aimm_pronounce_runs_select_own on public.aimm_pronounce_runs;
create policy aimm_pronounce_runs_select_own
  on public.aimm_pronounce_runs
  for select
  to authenticated
  using (auth.uid() = user_id);

revoke all on public.aimm_pronounce_runs from anon, authenticated;
grant select on public.aimm_pronounce_runs to authenticated;
grant select, insert, update, delete on public.aimm_pronounce_runs to service_role;

comment on table public.aimm_pronounce_runs is
  'AI MIX MASTERING 선택형 AI 정밀 교정(발음·독음) 사용 기록 — 가사 원문은 저장하지 않음 (월 한도 5/50/150회, 관리자 무제한)';
comment on column public.aimm_pronounce_runs.month is 'KST 기준 YYYY-MM';
comment on column public.aimm_pronounce_runs.lang is '교정 대상 언어 (ja | zh | en | es)';
comment on column public.aimm_pronounce_runs.line_count is 'AI로 판정한 줄 수 (1~30)';
comment on column public.aimm_pronounce_runs.char_count is 'AI로 판정한 전체 글자 수 (1~1500)';
comment on column public.aimm_pronounce_runs.provider is '실제 판정 공급자 (claude | openai)';
comment on column public.aimm_pronounce_runs.fallback is '주 공급자 실패로 백업 공급자를 사용했는지 여부';
comment on column public.aimm_pronounce_runs.charged is '월 한도 차감 여부 (성공 기록은 true)';

-- 회원별 advisory lock 안에서 월 한도 + 분당 상한을 확인하고 자리(행)를 먼저 예약한다.
create or replace function public.aimm_reserve_pronounce(
  p_user uuid,
  p_month text,
  p_limit integer,
  p_unlimited boolean,
  p_rate_per_min integer,
  p_lang text,
  p_line_count integer,
  p_char_count integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used integer := 0;
  v_recent integer := 0;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  select count(*) filter (where month = p_month and charged = true)
    into v_used
    from public.aimm_pronounce_runs where user_id = p_user;

  select count(*) into v_recent
    from public.aimm_pronounce_runs
   where user_id = p_user and created_at > now() - interval '1 minute';

  if v_recent >= p_rate_per_min then
    return jsonb_build_object('decision', 'rate_limited', 'used', v_used, 'limit', p_limit,
      'recent', v_recent, 'rate_per_min', p_rate_per_min);
  end if;
  if not coalesce(p_unlimited, false) and v_used >= p_limit then
    return jsonb_build_object('decision', 'quota_exhausted', 'used', v_used, 'limit', p_limit);
  end if;

  insert into public.aimm_pronounce_runs
    (user_id, month, lang, line_count, char_count, charged, fallback)
  values
    (p_user, p_month, p_lang, greatest(0, coalesce(p_line_count, 0)),
     greatest(0, coalesce(p_char_count, 0)), true, false)
  returning id into v_id;

  return jsonb_build_object('decision', 'reserved', 'id', v_id, 'used', v_used + 1, 'limit', p_limit);
end $$;

revoke all on function public.aimm_reserve_pronounce(uuid, text, integer, boolean, integer, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.aimm_reserve_pronounce(uuid, text, integer, boolean, integer, text, integer, integer)
  to service_role;

comment on function public.aimm_reserve_pronounce(uuid, text, integer, boolean, integer, text, integer, integer) is
  'AI MIX MASTERING — 선택형 AI 정밀 교정 월 한도 + 분당 상한 확인 후 aimm_pronounce_runs 자리 예약';
