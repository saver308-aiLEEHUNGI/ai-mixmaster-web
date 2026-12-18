import { resolveAuth } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getUsageSummary } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/run/local — 브라우저(기기 안) 렌더 1회 완료 기록. 월 한도·설문 게이트를 서버가 강제한다. */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const s = await getUsageSummary(auth.user.id);
    if (s.survey.required) {
      return err(
        "survey_required",
        "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
        409,
        undefined,
        { survey_required: true, usage: s.total, threshold: s.survey.threshold },
      );
    }
    if (s.used >= s.limit) {
      return err(
        "quota_exhausted",
        `이번 달 한도(${s.limit}곡)를 모두 사용했습니다.`,
        429,
        { n: s.limit },
        { quota: { used: s.used, limit: s.limit } },
      );
    }
    const db = getServiceClient();
    const { error } = await db.from("aimm_runs").insert({
      user_id: auth.user.id,
      kind: "local",
      month: monthKst(),
    });
    if (error) return err("run_failed", error.message, 500);
    return json({ ok: true });
  } catch (e) {
    return err("run_failed", (e as Error).message, 500);
  }
}
