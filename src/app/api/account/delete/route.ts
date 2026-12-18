import { resolveAuth } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/account/delete — 본인 계정 삭제 (auth 사용자 삭제 → aimm_* 데이터 cascade) */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  try {
    const db = getServiceClient();
    const { error } = await db.auth.admin.deleteUser(auth.user.id);
    if (error) return err("account_delete_failed", error.message, 500);
    return json({ ok: true });
  } catch (e) {
    return err("account_delete_failed", (e as Error).message, 500);
  }
}
