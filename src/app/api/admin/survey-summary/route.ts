import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { SURVEY_REASONS } from "@/lib/beta";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SurveyRow {
  user_id: string;
  willing: boolean;
  plan_choice: string | null;
  reasons: string[] | null;
  comment: string | null;
  usage_count: number | null;
  created_at: string;
}

interface RunRow {
  kind: string;
}

/** GET /api/admin/survey-summary — 관리자(saver308@gmail.com) 전용 설문 집계 */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind === "none") return err("unauthorized", "로그인이 필요합니다.", 401);
  if (auth.kind === "invalid") return err("unauthorized", "로그인이 필요합니다.", 401);
  if (!isAdminEmail(auth.user.email)) {
    return err("admin_only", "관리자만 볼 수 있습니다.", 403);
  }

  try {
    const db = getServiceClient();
    const { data: surveyData, error: se } = await db
      .from("aimm_surveys")
      .select("user_id,willing,plan_choice,reasons,comment,usage_count,created_at")
      .order("created_at", { ascending: false })
      .limit(1000);
    if (se) return err("summary_failed", se.message, 500);
    const rows = (surveyData ?? []) as SurveyRow[];

    const total = rows.length;
    const willingCount = rows.filter((r) => r.willing).length;
    const unwillingCount = total - willingCount;
    const pct = (n: number) => (total ? Math.round((n * 1000) / total) / 10 : 0);

    const reasons: Record<string, number> = { ...SURVEY_REASONS.yes.reduce((a, k) => ({ ...a, [k]: 0 }), {} as Record<string, number>), ...SURVEY_REASONS.no.reduce((a, k) => ({ ...a, [k]: 0 }), {} as Record<string, number>) };
    const plans: Record<string, number> = { starter: 0, pro: 0 };
    for (const r of rows) {
      for (const code of r.reasons ?? []) {
        if (code in reasons) reasons[code] += 1;
      }
      if (r.willing && r.plan_choice && r.plan_choice in plans) plans[r.plan_choice] += 1;
    }

    const { count: usersCount } = await db.from("users").select("id", { count: "exact", head: true });
    /* 실행/사용 집계는 실제로 차감된 행(charged = true)만 센다 — 무료 재렌더 행(charged = false) 제외 */
    const { count: runCount, error: re } = await db.from("aimm_runs").select("id", { count: "exact", head: true }).eq("charged", true);
    if (re) return err("summary_failed", re.message, 500);
    const { data: runKinds } = await db.from("aimm_runs").select("kind").eq("charged", true);
    const kindCounts = { gpu: 0, local: 0 };
    for (const r of (runKinds ?? []) as RunRow[]) {
      if (r.kind === "gpu") kindCounts.gpu += 1;
      else if (r.kind === "local") kindCounts.local += 1;
    }

    return json({
      ok: true,
      generated_at: new Date().toISOString(),
      total,
      willing_count: willingCount,
      unwilling_count: unwillingCount,
      willing_pct: pct(willingCount),
      unwilling_pct: pct(unwillingCount),
      reasons,
      plans,
      recent: rows.slice(0, 30).map((r) => ({
        at: r.created_at,
        willing: r.willing,
        plan_choice: r.willing ? r.plan_choice : null,
        reasons: r.reasons ?? [],
        comment: r.comment,
        usage_count: r.usage_count ?? 0,
      })),
      users: usersCount ?? 0,
      runs: runCount ?? 0,
      run_kinds: kindCounts,
    });
  } catch (e) {
    return err("summary_failed", (e as Error).message, 500);
  }
}
