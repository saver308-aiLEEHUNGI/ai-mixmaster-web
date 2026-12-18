import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getUsageSummary } from "@/lib/usage";
import { betaActive, BETA, monthLimit, SURVEY_AFTER } from "@/lib/beta";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind === "invalid") return err("unauthorized", "로그인이 필요합니다.", 401);

  if (auth.kind === "none") {
    const now = new Date();
    return json({
      ok: true,
      authenticated: false,
      plan: "free",
      beta: BETA,
      usage: {
        month: monthKst(now),
        used: 0,
        limit: monthLimit(now),
        total: 0,
        beta: betaActive(now),
      },
      survey: { threshold: SURVEY_AFTER, responded: false, required: false, answered_at: null },
    });
  }

  try {
    const user = auth.user;
    const summary = await getUsageSummary(user.id);
    return json({
      ok: true,
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.email.split("@")[0],
        created_at: user.created_at,
      },
      isAdmin: isAdminEmail(user.email),
      plan: "free",
      beta: BETA,
      usage: {
        month: summary.month,
        used: summary.used,
        limit: summary.limit,
        total: summary.total,
        beta: summary.beta,
      },
      survey: summary.survey,
    });
  } catch (e) {
    return err("me_failed", (e as Error).message, 500);
  }
}
