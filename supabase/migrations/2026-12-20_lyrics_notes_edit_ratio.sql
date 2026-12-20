-- ============================================================================
-- 공용 public.lyrics_notes — 인간 창작 기여도(수정 비율) 컬럼 추가
--   · AI 가사 초안/예시 원문 대비 사용자가 직접 고친 비율(0~100%)
--   · AI MIX MASTERING · K-AI MUSIC 내 방 보관함이 함께 쓰는 컬럼 (재실행 안전)
-- ============================================================================

alter table public.lyrics_notes add column if not exists edit_ratio integer default 0;

comment on column public.lyrics_notes.edit_ratio is
  'AI 가사 초안/예시 원문 대비 사용자가 직접 수정한 비율 (0~100%)';
