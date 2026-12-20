-- ============================================================================
-- AI MIXMASTER 단독 웹앱 — AI 맞춤 작사 공급자(Claude / OpenAI) 기록 컬럼 추가
--   · provider: 실제로 가사를 생성한 공급자 ('claude' | 'openai')
--   · fallback: 선택한 공급자가 실패해 다른 공급자로 자동 백업했는지 여부
--   · model: 실제 사용된 모델명 (claude-haiku-4-5-20251001 | gpt-4o-mini)
-- 재실행 안전. 기존 행은 provider null, fallback false 로 남는다.
-- ============================================================================

alter table public.aimm_lyrics_runs
  add column if not exists provider text;

alter table public.aimm_lyrics_runs
  add column if not exists fallback boolean not null default false;

comment on column public.aimm_lyrics_runs.provider is '실제 가사를 생성한 공급자 (claude | openai)';
comment on column public.aimm_lyrics_runs.fallback is '선택한 공급자 실패로 다른 공급자 자동 백업 사용 여부';
comment on column public.aimm_lyrics_runs.model is '실제 사용된 모델명 (claude-haiku-4-5-20251001 | gpt-4o-mini)';
