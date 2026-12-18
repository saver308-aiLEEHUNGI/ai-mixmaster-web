import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { getUsageSummary, loadSurveyRow } from "@/lib/usage";
import { SURVEY_AFTER, SURVEY_PLANS, SURVEY_REASONS } from "@/lib/beta";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/survey — 현재 회원의 응답 상태만 (집계는 절대 내려주지 않는다) */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind === "invalid") return err("unauthorized", "로그인이 필요합니다.", 401);
  if (auth.kind === "none") {
    return json({ ok: true, usage: 0, threshold: SURVEY_AFTER, responded: false, required: false, answered_at: null });
  }
  try {
    const s = await getUsageSummary(auth.user.id);
    return json({
      ok: true,
      usage: s.total,
      threshold: s.survey.threshold,
      responded: s.survey.responded,
      required: s.survey.required,
      answered_at: s.survey.answered_at,
    });
  } catch (e) {
    return err("survey_status_failed", (e as Error).message, 500);
  }
}

/** POST /api/survey — 회원 1인 1회 응답 저장 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  const body = await readBody(req);
  const willing = body.willing;
  if (typeof willing !== "boolean") {
    return err("survey_choice", "찬성·반대 중 하나를 골라 주세요.", 400);
  }

  let planChoice: string | null = null;
  if (willing) {
    planChoice = body.plan_choice == null ? null : String(body.plan_choice);
    if (!planChoice || !(SURVEY_PLANS as readonly string[]).includes(planChoice)) {
      return err("survey_plan", "요금제를 하나 골라 주세요.", 400);
    }
  }

  const allowed = SURVEY_REASONS[willing ? "yes" : "no"];
  const rawReasons = Array.isArray(body.reasons) ? body.reasons : [];
  const reasons: string[] = [];
  for (const r of rawReasons) {
    const code = String(r);
    if (allowed.includes(code) && !reasons.includes(code)) reasons.push(code);
  }
  if (!reasons.length) {
    return err("survey_reason", "이유를 하나 이상 골라 주세요.", 400);
  }
  const comment = String(body.comment ?? "").trim().slice(0, 300) || null;

  try {
    const existing = await loadSurveyRow(auth.user.id);
    if (existing) return err("survey_done", "이미 응답을 마쳤습니다.", 409);

    const summary = await getUsageSummary(auth.user.id);
    const db = getServiceClient();
    const { error } = await db.from("aimm_surveys").insert({
      user_id: auth.user.id,
      willing,
      plan_choice: willing ? planChoice : null,
      reasons,
      comment,
      usage_count: summary.total,
    });
    if (error) {
      if ((error as { code?: string }).code === "23505") {
        return err("survey_done", "이미 응답을 마쳤습니다.", 409);
      }
      return err("survey_save_failed", error.message, 500);
    }
    return json({ ok: true, answered_at: new Date().toISOString() }, { status: 201 });
  } catch (e) {
    return err("survey_save_failed", (e as Error).message, 500);
  }
}
