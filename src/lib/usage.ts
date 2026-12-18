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
  const { count: usedCount, error: e1 } = await db
    .from("aimm_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("month", month);
  if (e1) throw new Error(`aimm_runs 월 집계 실패: ${e1.message}`);
  const { count: totalCount, error: e2 } = await db
    .from("aimm_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);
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
