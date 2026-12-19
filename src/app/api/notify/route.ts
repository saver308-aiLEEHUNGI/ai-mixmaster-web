import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/notify — 유료 출시 알림 신청 이메일 저장.
 * 로그인 여부와 관계없이 받되, 로그인 상태면 user_id 도 함께 남긴다.
 * 같은 이메일(대소문자 무시, 소문자로 저장)은 한 번만 저장한다.
 */
export async function POST(req: Request) {
  const body = await readBody(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const sourceRaw = String(body.source ?? "plan_tab");
  const source = sourceRaw === "pricing_modal" ? "pricing_modal" : "plan_tab";
  const planRaw = String(body.plan ?? "");
  const plan = planRaw === "starter" || planRaw === "pro" || planRaw === "free" ? planRaw : null;

  if (!EMAIL_RE.test(email) || email.length > 320) {
    return err("invalid_email", "이메일 주소를 확인해 주세요.", 422);
  }

  try {
    const auth = await resolveAuth(req);
    const userId = auth.kind === "user" ? auth.user.id : null;
    const db = getServiceClient();

    // 이미 신청한 이메일이면 중복 저장 없이 성공 처리
    const { data: existing, error: e0 } = await db
      .from("aimm_notify")
      .select("id")
      .eq("email", email)
      .maybeSingle();
    if (e0) return err("notify_failed", e0.message, 500);
    if (existing) return json({ ok: true, already: true });

    const { error } = await db.from("aimm_notify").insert({ email, user_id: userId, source, plan_interest: plan });
    if (error) {
      // 동시 요청 등으로 유니크 인덱스(lower(email))에 걸린 경우 — 이미 저장된 것으로 본다
      if ((error as { code?: string }).code === "23505") return json({ ok: true, already: true });
      return err("notify_failed", error.message, 500);
    }
    return json({ ok: true, already: false });
  } catch (e) {
    return err("notify_failed", (e as Error).message, 500);
  }
}
