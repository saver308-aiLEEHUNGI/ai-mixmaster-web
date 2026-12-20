-- ============================================================================
-- AI MIX MASTERING — 사운드 디렉팅(인간 기여) 이력 + 위변조 방지 지문(proof_hash)
--   · aimm_runs.track_title     : 곡명 (파일명에서 확장자 제거)
--   · aimm_runs.contrib_summary : 사운드 디렉팅 요약 (예: 직접 사운드 디렉팅 4항목 (...))
--   · aimm_runs.contrib_detail  : 사운드 디렉팅 상세 (jsonb — 항목·설정값·기준값)
--   · aimm_runs.manual_count    : 사용자가 직접 조절한 항목 수 (0 = 원클릭 자동/원본 유지)
--   · aimm_runs.proof_hash      : 서버 생성 SHA-256 지문 (user_id+track_hash+track_title+
--                                 contrib_summary+contrib_detail+created_at)
--   · lyrics_notes.proof_hash   : 서버 생성 SHA-256 지문 (lyrics+edit_ratio+created_at)
-- 재실행 안전(ADD COLUMN IF NOT EXISTS). 기존 K-AI MUSIC 테이블은 건드리지 않는다.
-- ============================================================================

alter table public.aimm_runs
  add column if not exists track_title text,
  add column if not exists contrib_summary text,
  add column if not exists contrib_detail jsonb,
  add column if not exists manual_count integer not null default 0,
  add column if not exists proof_hash text;

comment on column public.aimm_runs.track_title is '곡명 (파일명 확장자 제거)';
comment on column public.aimm_runs.contrib_summary is '사운드 디렉팅(인간 기여) 요약 문자열';
comment on column public.aimm_runs.contrib_detail is '사운드 디렉팅 상세 기록 (항목·설정값·기준값 jsonb)';
comment on column public.aimm_runs.manual_count is '사용자가 직접 조절한 사운드 디렉팅 항목 수 (0=원클릭 자동/원본 유지)';
comment on column public.aimm_runs.proof_hash is '서버 생성 SHA-256 위변조 방지 지문 (user_id+track_hash+track_title+contrib_summary+contrib_detail+created_at)';

alter table public.lyrics_notes
  add column if not exists proof_hash text;

comment on column public.lyrics_notes.proof_hash is '서버 생성 SHA-256 위변조 방지 지문 (lyrics+edit_ratio+created_at)';
