import { resolveAuth } from "@/lib/auth";
import { json, err } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { deletePrefix } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/account/delete — 본인 계정 삭제 (출시 조건 3)
 *   1) Cloudflare R2 의 ai-mixmaster/{userId}/ 객체 전부 삭제 (접두어 제한 — 다른 서비스 파일은 건드리지 않는다)
 *   2) 본인 cs_tickets(공용 테이블, 두 앱) 의 user_email 익명화 — user_id 는 auth 삭제 시 set null
 *   3) 본인 aimm_notify 알림 신청 이메일 행 삭제
 *   4) auth 사용자 삭제 → aimm_* 테이블 cascade, 공용 lyrics_notes 도 auth.users FK ON DELETE CASCADE 로 함께 삭제
 *      (K-AI MUSIC 의 다른 회원 lyrics_notes 는 영향 없음 — FK 로 본인 행만 지워진다)
 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  try {
    const db = getServiceClient();
    const uid = auth.user.id;
    const anonEmail = `deleted-${uid.slice(0, 8)}@anonymous.invalid`;

    /* 1) R2 업로드/결과 파일 삭제 — 실패해도 1일 수명주기 규칙이 뒤에서 지우므로 계정 삭제는 계속한다 */
    try {
      await deletePrefix(`ai-mixmaster/${uid}/`);
    } catch (e) {
      console.error("[account/delete] R2 prefix delete failed:", (e as Error).message);
    }

    /* 2) 문의 이메일 익명화 (문의 내용·답변은 남기되 개인 식별 이메일을 지운다) */
    const { error: csErr } = await db.from("cs_tickets").update({ user_email: anonEmail }).eq("user_id", uid);
    if (csErr) return err("account_delete_failed", `문의 이메일 정리 실패: ${csErr.message}`, 500);

    /* 3) 유료 출시 알림 신청 이메일 삭제 (회원 연결 행 + 같은 이메일로 남은 비로그인 신청 행) */
    const { error: n1 } = await db.from("aimm_notify").delete().eq("user_id", uid);
    if (n1) console.error("[account/delete] aimm_notify(user_id) delete failed:", n1.message);
    const email = (auth.user.email || "").trim().toLowerCase();
    if (email) {
      const { error: n2 } = await db.from("aimm_notify").delete().eq("email", email);
      if (n2) console.error("[account/delete] aimm_notify(email) delete failed:", n2.message);
    }

    /* 4) auth 사용자 삭제 → aimm_* / 공용 lyrics_notes(본인 행) cascade */
    const { error } = await db.auth.admin.deleteUser(uid);
    if (error) return err("account_delete_failed", error.message, 500);
    return json({ ok: true });
  } catch (e) {
    return err("account_delete_failed", (e as Error).message, 500);
  }
}
