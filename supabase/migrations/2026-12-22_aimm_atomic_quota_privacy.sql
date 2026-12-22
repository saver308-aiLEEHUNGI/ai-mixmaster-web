-- ============================================================================
-- AI MIX MASTERING — 출시 조건 1~4 후속(클로드 수정지시서 2026-12-22)
--   1) 월 한도 동시 요청 우회 — 검사·기록을 Postgres 함수 하나로 원자화
--        · 회원별 pg_advisory_xact_lock(hashtext(p_user::text)) 로 직렬화
--        · aimm_charge_gpu   : GPU dispatch 차감 판정 + aimm_runs 기록
--        · aimm_charge_local : 브라우저 렌더 기록 판정 + aimm_runs 기록
--        · aimm_reserve_lyrics: AI 작사 월 한도 + 분당 상한 예약
--        · aimm_cs_insert_limited: 문의 접수 하루 상한 + insert
--        · aimm_create_job_limited: 미실행 작업 1시간 상한 + job insert
--        · 함수 실행 권한은 service_role 에만 준다.
--   2) 업로드 크기 미검증 — aimm_runs.input_etag (R2 ETag=업로드 파일 MD5) 로
--        곡 지문(track_hash)을 서버에서 검증한다. 다른 파일을 같은 지문으로 신고하면
--        신고 지문을 버리고 서버 지문(et_<md5>)을 새 곡으로 기록한다.
--   3) (R2 수명주기·계정 삭제는 코드/운영 설정) — 탈퇴 시 문의 이메일 익명화를 위한
--        함수는 두지 않고 서버 코드에서 service_role 로 처리한다.
--   4) GPU 15분 초과 실패·환급은 status 라우트에서 aimm_runs 삭제로 처리한다.
--   + users.role/plan/points/pending_points 를 관리자·service_role 외에는
--     바꾸지 못하게 하는 방어 트리거(이미 열 단위 권한으로 막혀 있음 — 이중 방어).
-- K-AI MUSIC 테이블·함수는 건드리지 않는다. 재실행 안전.
-- ============================================================================

-- ------------------------------------------------------------------ columns --
alter table public.aimm_runs add column if not exists input_etag text;
alter table public.aimm_jobs add column if not exists input_etag text;

comment on column public.aimm_runs.input_etag is
  'GPU 실행 시 업로드 객체의 R2 ETag(MD5) — 브라우저가 신고한 track_hash 가 같은 곡인지 서버가 대조하는 값';
comment on column public.aimm_jobs.input_etag is
  'dispatch 시 확인한 업로드 객체의 R2 ETag(MD5)';

create index if not exists aimm_runs_user_month_track_etag_idx
  on public.aimm_runs (user_id, month, track_hash, input_etag)
  where track_hash is not null;

-- ---------------------------------------------------------------- functions --

-- 1-A. GPU dispatch: 같은 회원의 동시 요청을 잠그고 한도/무료 재렌더/설문을 판정한 뒤 aimm_runs 에 기록
create or replace function public.aimm_charge_gpu(
  p_user uuid,
  p_job_id uuid,
  p_month text,
  p_track_hash text,
  p_input_etag text,
  p_limit integer,
  p_survey_threshold integer,
  p_admin boolean,
  p_fields jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.aimm_runs%rowtype;
  v_used integer := 0;
  v_total integer := 0;
  v_has integer := 0;
  v_free integer := 0;
  v_etag_rows integer := 0;
  v_etag_match integer := 0;
  v_hash text := nullif(p_track_hash, '');
  v_charged boolean := false;
  v_repeat boolean := false;
  v_id uuid;
  v_created timestamptz := now();
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  select * into v_existing from public.aimm_runs where job_id = p_job_id;
  if found then
    return jsonb_build_object(
      'decision', 'existing', 'run_id', v_existing.id, 'charged', v_existing.charged,
      'track_hash', v_existing.track_hash, 'reused', true);
  end if;

  -- 서버 검증: 같은 track_hash 의 이전 기록에 업로드 ETag 가 있는데 모두 지금 ETag 와 다르면
  -- (다른 파일을 같은 곡 지문으로 신고) 신고 지문을 버리고 서버 지문으로 새 곡 기록한다.
  if v_hash is not null and p_input_etag is not null then
    select
      count(*) filter (where input_etag is not null),
      count(*) filter (where input_etag = p_input_etag)
      into v_etag_rows, v_etag_match
      from public.aimm_runs
     where user_id = p_user and month = p_month and track_hash = v_hash;
    if v_etag_rows > 0 and v_etag_match = 0 then
      v_hash := null;
    end if;
  end if;
  if v_hash is null then
    v_hash := 'et_' || coalesce(p_input_etag, gen_random_uuid()::text);
  end if;

  select count(*), count(*) filter (where charged = false)
    into v_has, v_free
    from public.aimm_runs
   where user_id = p_user and month = p_month and track_hash = v_hash;

  v_repeat := (v_has > 0 and v_free < 10);

  if v_repeat then
    v_charged := false;
  else
    if not coalesce(p_admin, false) then
      select count(*) filter (where month = p_month and charged = true),
             count(*) filter (where charged = true)
        into v_used, v_total
        from public.aimm_runs
       where user_id = p_user;

      if v_total >= p_survey_threshold
         and not exists (select 1 from public.aimm_surveys where user_id = p_user) then
        return jsonb_build_object('decision', 'survey_required', 'total', v_total,
          'threshold', p_survey_threshold, 'used', v_used, 'limit', p_limit);
      end if;
      if v_used >= p_limit then
        return jsonb_build_object('decision', 'quota_exhausted', 'used', v_used, 'limit', p_limit);
      end if;
    end if;
    v_charged := true;
  end if;

  insert into public.aimm_runs (
    user_id, job_id, kind, month, track_hash, charged, input_etag,
    track_title, contrib_summary, contrib_detail, manual_count, created_at
  ) values (
    p_user, p_job_id, 'gpu', p_month, v_hash, v_charged, p_input_etag,
    p_fields->>'track_title',
    p_fields->>'contrib_summary',
    case
      when p_fields ? 'contrib_detail' and jsonb_typeof(p_fields->'contrib_detail') <> 'null'
        then p_fields->'contrib_detail'
      else null
    end,
    coalesce((p_fields->>'manual_count')::integer, 0),
    v_created
  )
  returning id into v_id;

  select count(*) filter (where month = p_month and charged = true),
         count(*) filter (where charged = true)
    into v_used, v_total
    from public.aimm_runs
   where user_id = p_user;

  return jsonb_build_object(
    'decision', case when v_charged then 'charged' else 'repeat' end,
    'run_id', v_id,
    'charged', v_charged,
    'track_hash', v_hash,
    'created_at', v_created,
    'used', v_used,
    'limit', p_limit,
    'total', v_total,
    'free_left', greatest(0, 10 - (v_free + case when v_charged then 0 else 1 end)),
    'has_track', v_has > 0
  );
end $$;

-- 1-B. 브라우저 렌더 기록: 같은 잠금 안에서 멱등(run_id)·bypass·무료 재렌더·설문·한도 판정 + aimm_runs 기록
create or replace function public.aimm_charge_local(
  p_user uuid,
  p_month text,
  p_track_hash text,
  p_bypass boolean,
  p_run_id text,
  p_limit integer,
  p_survey_threshold integer,
  p_admin boolean,
  p_fields jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.aimm_runs%rowtype;
  v_used integer := 0;
  v_total integer := 0;
  v_has integer := 0;
  v_free integer := 0;
  v_hash text := nullif(p_track_hash, '');
  v_charged boolean := false;
  v_bypass boolean := coalesce(p_bypass, false);
  v_id uuid;
  v_created timestamptz := now();
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  if p_run_id is not null then
    select * into v_existing from public.aimm_runs where user_id = p_user and run_id = p_run_id;
    if found then
      select count(*) filter (where month = p_month and charged = true),
             count(*) filter (where charged = true)
        into v_used, v_total
        from public.aimm_runs where user_id = p_user;
      return jsonb_build_object('decision', 'idempotent', 'run_id', v_existing.id,
        'proof_hash', v_existing.proof_hash, 'charged', v_existing.charged,
        'used', v_used, 'limit', p_limit, 'total', v_total);
    end if;
  end if;

  if v_bypass then
    insert into public.aimm_runs (
      user_id, kind, month, run_id, track_hash, charged,
      track_title, contrib_summary, contrib_detail, manual_count, created_at
    ) values (
      p_user, 'local', p_month, p_run_id, null, false,
      p_fields->>'track_title', p_fields->>'contrib_summary',
      case when p_fields ? 'contrib_detail' and jsonb_typeof(p_fields->'contrib_detail') <> 'null'
        then p_fields->'contrib_detail' else null end,
      coalesce((p_fields->>'manual_count')::integer, 0), v_created
    ) returning id into v_id;
    select count(*) filter (where month = p_month and charged = true),
           count(*) filter (where charged = true)
      into v_used, v_total
      from public.aimm_runs where user_id = p_user;
    return jsonb_build_object('decision', 'bypass', 'run_id', v_id, 'charged', false,
      'used', v_used, 'limit', p_limit, 'total', v_total, 'created_at', v_created);
  end if;

  if v_hash is not null then
    select count(*), count(*) filter (where charged = false)
      into v_has, v_free
      from public.aimm_runs
     where user_id = p_user and month = p_month and track_hash = v_hash;
  end if;

  if v_hash is not null and v_has > 0 and v_free < 10 then
    insert into public.aimm_runs (
      user_id, kind, month, run_id, track_hash, charged,
      track_title, contrib_summary, contrib_detail, manual_count, created_at
    ) values (
      p_user, 'local', p_month, p_run_id, v_hash, false,
      p_fields->>'track_title', p_fields->>'contrib_summary',
      case when p_fields ? 'contrib_detail' and jsonb_typeof(p_fields->'contrib_detail') <> 'null'
        then p_fields->'contrib_detail' else null end,
      coalesce((p_fields->>'manual_count')::integer, 0), v_created
    ) returning id into v_id;
    select count(*) filter (where month = p_month and charged = true),
           count(*) filter (where charged = true)
      into v_used, v_total
      from public.aimm_runs where user_id = p_user;
    return jsonb_build_object('decision', 'repeat', 'run_id', v_id, 'charged', false,
      'repeat', true, 'free_left', greatest(0, 10 - (v_free + 1)),
      'used', v_used, 'limit', p_limit, 'total', v_total, 'created_at', v_created);
  end if;

  if not coalesce(p_admin, false) then
    select count(*) filter (where month = p_month and charged = true),
           count(*) filter (where charged = true)
      into v_used, v_total
      from public.aimm_runs where user_id = p_user;
    if v_total >= p_survey_threshold
       and not exists (select 1 from public.aimm_surveys where user_id = p_user) then
      return jsonb_build_object('decision', 'survey_required', 'total', v_total,
        'threshold', p_survey_threshold, 'used', v_used, 'limit', p_limit);
    end if;
    if v_used >= p_limit then
      return jsonb_build_object('decision', 'quota_exhausted', 'used', v_used, 'limit', p_limit);
    end if;
  end if;

  insert into public.aimm_runs (
    user_id, kind, month, run_id, track_hash, charged,
    track_title, contrib_summary, contrib_detail, manual_count, created_at
  ) values (
    p_user, 'local', p_month, p_run_id, v_hash, true,
    p_fields->>'track_title', p_fields->>'contrib_summary',
    case when p_fields ? 'contrib_detail' and jsonb_typeof(p_fields->'contrib_detail') <> 'null'
      then p_fields->'contrib_detail' else null end,
    coalesce((p_fields->>'manual_count')::integer, 0), v_created
  ) returning id into v_id;

  select count(*) filter (where month = p_month and charged = true),
         count(*) filter (where charged = true)
    into v_used, v_total
    from public.aimm_runs where user_id = p_user;

  return jsonb_build_object('decision', 'charged', 'run_id', v_id, 'charged', true,
    'track_hash', v_hash, 'used', v_used, 'limit', p_limit, 'total', v_total,
    'has_track', v_has > 0, 'rerender_limit_exceeded', (v_has > 0 and v_free >= 10),
    'created_at', v_created);
end $$;

-- 1-C. AI 작사: 월 한도 + 분당 상한을 같은 잠금 안에서 확인하고 자리(행)를 먼저 예약한다.
--      성공하면 라우트가 model/provider/fallback 을 채우고, 실패하면 그 행을 지운다.
create or replace function public.aimm_reserve_lyrics(
  p_user uuid,
  p_month text,
  p_limit integer,
  p_unlimited boolean,
  p_rate_per_min integer,
  p_genre text,
  p_mood text,
  p_lang text,
  p_theme text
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
    from public.aimm_lyrics_runs where user_id = p_user;

  select count(*) into v_recent
    from public.aimm_lyrics_runs
   where user_id = p_user and created_at > now() - interval '1 minute';

  if v_recent >= p_rate_per_min then
    return jsonb_build_object('decision', 'rate_limited', 'used', v_used, 'limit', p_limit,
      'recent', v_recent, 'rate_per_min', p_rate_per_min);
  end if;
  if not coalesce(p_unlimited, false) and v_used >= p_limit then
    return jsonb_build_object('decision', 'quota_exhausted', 'used', v_used, 'limit', p_limit);
  end if;

  insert into public.aimm_lyrics_runs (user_id, month, genre, mood, lang, theme, charged, fallback)
  values (p_user, p_month, p_genre, p_mood, p_lang, p_theme, true, false)
  returning id into v_id;

  return jsonb_build_object('decision', 'reserved', 'id', v_id, 'used', v_used + 1, 'limit', p_limit);
end $$;

-- 1-D. CS 문의 접수: 회원당 하루 상한(KST 기준) 안에서만 insert
create or replace function public.aimm_cs_insert_limited(
  p_user uuid,
  p_email text,
  p_category text,
  p_title text,
  p_content text,
  p_daily_limit integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer := 0;
  v_day_start timestamptz;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));
  v_day_start := date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul';

  select count(*) into v_count
    from public.cs_tickets
   where user_id = p_user and app_name = 'ai-mixmaster' and created_at >= v_day_start;

  if v_count >= p_daily_limit then
    return jsonb_build_object('decision', 'rate_limited', 'count', v_count, 'limit', p_daily_limit);
  end if;

  insert into public.cs_tickets (app_name, user_id, user_email, category, title, content, status, reported_to_owner)
  values ('ai-mixmaster', p_user, p_email, p_category, p_title, p_content, 'open', false)
  returning id into v_id;

  return jsonb_build_object('decision', 'inserted', 'id', v_id, 'count', v_count + 1);
end $$;

-- 2-A. GPU job 생성: 회원당 최근 1시간 미실행(created/dispatching) 작업 상한 안에서만 insert
create or replace function public.aimm_create_job_limited(
  p_user uuid,
  p_id uuid,
  p_filename text,
  p_name text,
  p_size bigint,
  p_input_key text,
  p_result_key text,
  p_bit_depth integer,
  p_sample_rate integer,
  p_track_hash text,
  p_pending_limit integer,
  p_window_min integer,
  p_admin boolean
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer := 0;
  v_since timestamptz;
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  if not coalesce(p_admin, false) then
    v_since := now() - make_interval(mins => greatest(1, coalesce(p_window_min, 60)));
    select count(*) into v_count
      from public.aimm_jobs
     where user_id = p_user and status in ('created', 'dispatching') and created_at >= v_since;
    if v_count >= p_pending_limit then
      return jsonb_build_object('decision', 'too_many', 'count', v_count, 'limit', p_pending_limit,
        'window_min', p_window_min);
    end if;
  end if;

  insert into public.aimm_jobs (id, user_id, filename, name, file_size_bytes, input_key, result_key,
    bit_depth, sample_rate, status, track_hash)
  values (p_id, p_user, p_filename, p_name, p_size, p_input_key, p_result_key,
    p_bit_depth, p_sample_rate, 'created', p_track_hash);

  return jsonb_build_object('decision', 'inserted', 'id', p_id, 'count', v_count + 1);
end $$;

-- 실행 권한: service_role 만 (anon/authenticated 는 실행 불가)
revoke all on function public.aimm_charge_gpu(uuid, uuid, text, text, text, integer, integer, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.aimm_charge_local(uuid, text, text, boolean, text, integer, integer, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.aimm_reserve_lyrics(uuid, text, integer, boolean, integer, text, text, text, text) from public, anon, authenticated;
revoke all on function public.aimm_cs_insert_limited(uuid, text, text, text, text, integer) from public, anon, authenticated;
revoke all on function public.aimm_create_job_limited(uuid, uuid, text, text, bigint, text, text, integer, integer, text, integer, integer, boolean) from public, anon, authenticated;

grant execute on function public.aimm_charge_gpu(uuid, uuid, text, text, text, integer, integer, boolean, jsonb) to service_role;
grant execute on function public.aimm_charge_local(uuid, text, text, boolean, text, integer, integer, boolean, jsonb) to service_role;
grant execute on function public.aimm_reserve_lyrics(uuid, text, integer, boolean, integer, text, text, text, text) to service_role;
grant execute on function public.aimm_cs_insert_limited(uuid, text, text, text, text, integer) to service_role;
grant execute on function public.aimm_create_job_limited(uuid, uuid, text, text, bigint, text, text, integer, integer, text, integer, integer, boolean) to service_role;

-- ---------------------------------------------------------------- users guard --
-- 회원이 자기 role·plan·points 를 바꾸지 못하게 하는 이중 방어 트리거.
-- (이미 authenticated 에게는 display_name·phone·store_name·store_industry 외 UPDATE 권한이 없다.)
-- service_role / postgres 로 실행되는 서버 코드(K-AI MUSIC 포함)는 그대로 허용한다.
create or replace function public.aimm_users_guard_privileged()
returns trigger
language plpgsql
as $$
begin
  if (new.role is distinct from old.role
      or new.plan is distinct from old.plan
      or new.points is distinct from old.points
      or new.pending_points is distinct from old.pending_points)
     and current_user not in ('service_role', 'postgres', 'supabase_admin') then
    raise exception 'privileged columns cannot be changed by %', current_user using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists users_guard_privileged on public.users;
create trigger users_guard_privileged
  before update on public.users
  for each row execute function public.aimm_users_guard_privileged();

comment on function public.aimm_charge_gpu(uuid, uuid, text, text, text, integer, integer, boolean, jsonb) is
  'AI MIX MASTERING — GPU dispatch 한도·무료 재렌더·설문 판정과 aimm_runs 기록을 회원별 advisory lock 안에서 원자화';
comment on function public.aimm_charge_local(uuid, text, text, boolean, text, integer, integer, boolean, jsonb) is
  'AI MIX MASTERING — 브라우저 렌더 기록 판정(멱등·bypass·무료 재렌더·설문·한도)과 aimm_runs 기록을 원자화';
comment on function public.aimm_reserve_lyrics(uuid, text, integer, boolean, integer, text, text, text, text) is
  'AI MIX MASTERING — AI 작사 월 한도 + 분당 상한 확인 후 aimm_lyrics_runs 자리 예약';
comment on function public.aimm_cs_insert_limited(uuid, text, text, text, text, integer) is
  'AI MIX MASTERING — CS 문의 하루 상한 확인 후 cs_tickets insert';
comment on function public.aimm_create_job_limited(uuid, uuid, text, text, bigint, text, text, integer, integer, text, integer, integer, boolean) is
  'AI MIX MASTERING — 최근 1시간 미실행 GPU 작업 상한 확인 후 aimm_jobs insert';
