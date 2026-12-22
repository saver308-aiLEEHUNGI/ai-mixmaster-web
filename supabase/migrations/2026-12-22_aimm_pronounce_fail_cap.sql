-- ============================================================================
-- AI MIX MASTERING — 선택형 AI 정밀 교정(발음·독음) 하루 실패 상한 추가
--   · 2026-12-22_aimm_pronounce_runs.sql 의 aimm_reserve_pronounce 를 대체한다.
--   · 실패한 요청은 이제 예약 행을 지우지 않고 charged = false 로 남긴다(라우트).
--     분당 상한(회원당 5회)은 charged 값과 무관하게 최근 1분의 모든 행을 세고,
--     여기에 더해 회원당 하루 실패(charged = false) 행이 20건 이상이면
--     새 예약을 거절(rate_limited)해 반복 실패로 AI 비용을 우회하지 못하게 한다.
--   · 월 한도(charged = true)는 그대로 free 5 / starter 50 / pro 150, 관리자 무제한.
--   · 실행 권한은 service_role 에만 준다. 재실행 안전.
--   · 가사 원문은 저장하지 않는다(언어·줄 수·글자 수·공급자만 기록).
-- ============================================================================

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
  v_failed integer := 0;
  v_id uuid;
  v_fail_cap constant integer := 20;
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  select count(*) filter (where month = p_month and charged = true)
    into v_used
    from public.aimm_pronounce_runs where user_id = p_user;

  -- 분당 상한: 성공·실패(charged=false) 행 모두 센다.
  select count(*) into v_recent
    from public.aimm_pronounce_runs
   where user_id = p_user and created_at > now() - interval '1 minute';

  if v_recent >= p_rate_per_min then
    return jsonb_build_object('decision', 'rate_limited', 'used', v_used, 'limit', p_limit,
      'recent', v_recent, 'rate_per_min', p_rate_per_min);
  end if;

  -- 하루 실패 상한: 실패로 남은 예약 행(charged=false)이 24시간 안에 20건 이상이면 거절.
  select count(*) into v_failed
    from public.aimm_pronounce_runs
   where user_id = p_user and charged = false
     and created_at > now() - interval '1 day';

  if v_failed >= v_fail_cap then
    return jsonb_build_object('decision', 'rate_limited', 'used', v_used, 'limit', p_limit,
      'failed_today', v_failed, 'fail_cap', v_fail_cap);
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
  'AI MIX MASTERING — 선택형 AI 정밀 교정 월 한도 + 분당 상한 + 하루 실패 상한(20회) 확인 후 aimm_pronounce_runs 자리 예약';
comment on column public.aimm_pronounce_runs.charged is
  '월 한도 차감 여부 — 성공 기록은 true, AI 실패로 남은 기록은 false (분당·하루 실패 상한에만 집계)';
