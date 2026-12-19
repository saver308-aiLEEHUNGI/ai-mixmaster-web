import { getServiceClient } from "./supabase";
import { monthKst } from "./r2";
import { betaActive, monthLimit, SURVEY_AFTER } from "./beta";

export interface SurveyRow {
  id: string;
  user_id: string;
  willing: boolean;
  plan_choice: string | null;
  reasons: string[];
  comment: string | null;
  usage_count: number;
  created_at: string;
}

/** 곡당 월 무료 재렌더 상한 (최초 1회 차감 + 무료 재렌더 10회 = 총 11회까지 추가 차감 없음) */
export const FREE_RERENDERS_PER_TRACK = 10;

export interface TrackRevisionState {
  hasTrack: boolean;
  freeUsed: number;
  repeatAllowed: boolean;
  freeLeft: number;
}

/** 같은 달·같은 회원·같은 곡(track_hash)의 무료 재렌더 사용 현황 (aimm_runs.charged = false 행 수) */
export async function getTrackRevisionState(
  userId: string,
  month: string,
  trackHash: string | null,
): Promise<TrackRevisionState> {
  if (!trackHash) {
    return { hasTrack: false, freeUsed: 0, repeatAllowed: false, freeLeft: FREE_RERENDERS_PER_TRACK };
  }
  const db = getServiceClient();
  const { data, error } = await db
    .from("aimm_runs")
    .select("charged")
    .eq("user_id", userId)
    .eq("month", month)
    .eq("track_hash", trackHash);
  if (error) throw new Error(`aimm_runs 곡 이력 조회 실패: ${error.message}`);
  const rows = (data ?? []) as { charged: boolean | null }[];
  const freeUsed = rows.filter((r) => r.charged === false).length;
  return {
    hasTrack: rows.length > 0,
    freeUsed,
    repeatAllowed: rows.length > 0 && freeUsed < FREE_RERENDERS_PER_TRACK,
    freeLeft: Math.max(0, FREE_RERENDERS_PER_TRACK - freeUsed),
  };
}

export interface UsageSummary {
  month: string;
  used: number;
  limit: number;
  total: number;
  beta: boolean;
  survey: {
    threshold: number;
    responded: boolean;
    required: boolean;
    answered_at: string | null;
  };
}

export async function loadSurveyRow(userId: string): Promise<SurveyRow | null> {
  const db = getServiceClient();
  const { data, error } = await db
    .from("aimm_surveys")
    .select("id,user_id,willing,plan_choice,reasons,comment,usage_count,created_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`aimm_surveys 조회 실패: ${error.message}`);
  return (data as SurveyRow | null) ?? null;
}

export async function getUsageSummary(userId: string, now = new Date()): Promise<UsageSummary> {
  const db = getServiceClient();
  const month = monthKst(now);
  /* 사용량 집계는 실제로 차감된 행(charged = true)만 센다 — 무료 재렌더 행(charged = false)은 제외 */
  const { count: usedCount, error: e1 } = await db
    .from("aimm_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("month", month)
    .eq("charged", true);
  if (e1) throw new Error(`aimm_runs 월 집계 실패: ${e1.message}`);
  const { count: totalCount, error: e2 } = await db
    .from("aimm_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("charged", true);
  if (e2) throw new Error(`aimm_runs 누적 집계 실패: ${e2.message}`);
  const surveyRow = await loadSurveyRow(userId);

  const used = usedCount ?? 0;
  const total = totalCount ?? 0;
  const responded = Boolean(surveyRow);
  return {
    month,
    used,
    limit: monthLimit(now),
    total,
    beta: betaActive(now),
    survey: {
      threshold: SURVEY_AFTER,
      responded,
      required: total >= SURVEY_AFTER && !responded,
      answered_at: surveyRow?.created_at ?? null,
    },
  };
}
