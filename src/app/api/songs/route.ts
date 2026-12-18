import { resolveAuth } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getUsageSummary } from "@/lib/usage";
import { monthKst } from "@/lib/r2";
import { monthLimit } from "@/lib/beta";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/songs — 단독 웹은 기기에서 파일을 고르므로 곡 목록 대신 이번 달 사용량만 내려준다. */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind === "invalid") return err("unauthorized", "로그인이 필요합니다.", 401);
  if (auth.kind === "none") {
    return json({ ok: true, songs: [], quota: { month: monthKst(), used: 0, limit: monthLimit() } });
  }
  try {
    const s = await getUsageSummary(auth.user.id);
    return json({ ok: true, songs: [], quota: { month: s.month, used: s.used, limit: s.limit } });
  } catch (e) {
    return err("songs_failed", (e as Error).message, 500);
  }
}
