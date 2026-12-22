import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { CS_AI_ACK_PREFIX, CS_AI_AUTO_PREFIX, generateCsAiReply } from "@/lib/cs-ai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * 공용 CS · 정책의견 · 방향제시 접수/답변 API (AI MIX MASTERING)
 * 테이블: public.cs_tickets (K-AI MUSIC 과 공용, app_name = 'ai-mixmaster')
 *
 *  GET   /api/cs   — 회원: 본인 티켓 목록 / 관리자: 전체 목록 + 필터(status·category·app_name)
 *  POST  /api/cs   — 로그인 회원이 문의·의견 등록 { category, title, content }
 *                     → 접수 직후 5개국어 AI 응답을 붙인다 (lib/cs-ai.ts)
 *                       · 일반 Q&A: admin_reply = '🤖 AI 자동응답\n\n' + 답변, status='answered', reported_to_owner=true
 *                       · bug / policy / 결제·환불 Q&A: admin_reply = '🤖 AI 1차 접수 안내\n\n' + 안내,
 *                         status='open', reported_to_owner=false 유지 (4시간 CS 감시가 대표 보고)
 *                       · AI 실패·타임아웃 시에도 티켓 등록은 정상 성공(open 유지)
 *  PATCH /api/cs   — 관리자 전용 답변·상태 변경 { id, admin_reply, status, reported_to_owner }
 */

const APP_NAME = "ai-mixmaster";
/** 회원당 하루 문의 접수 상한 (출시 조건 1) */
const CS_DAILY_LIMIT = 10;
const CATEGORIES = ["qa", "policy", "bug"] as const;
const STATUSES = ["open", "answered", "closed"] as const;
const APP_NAMES = ["ai-mixmaster", "k-aimusic"] as const;

interface TicketRow {
  id: string;
  app_name: string;
  user_id: string | null;
  user_email: string;
  category: string;
  title: string;
  content: string;
  status: string;
  admin_reply: string | null;
  replied_at: string | null;
  reported_to_owner: boolean;
  created_at: string;
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/** 관리자 판정: ADMIN_EMAILS(saver308@gmail.com) 또는 공용 users.role = 'admin' */
async function isAdminUser(user: { id: string; email: string }): Promise<boolean> {
  if (isAdminEmail(user.email)) return true;
  try {
    const db = getServiceClient();
    const { data } = await db.from("users").select("role").eq("id", user.id).maybeSingle();
    return (data as { role?: string } | null)?.role === "admin";
  } catch {
    return false;
  }
}

/** GET /api/cs */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  const admin = await isAdminUser(auth.user);
  const url = new URL(req.url);
  const statusParam = (url.searchParams.get("status") ?? "").trim();
  const categoryParam = (url.searchParams.get("category") ?? "").trim();
  const appParam = (url.searchParams.get("app_name") ?? "").trim();
  const onlyUnanswered = url.searchParams.get("unanswered") === "1";

  try {
    const db = getServiceClient();

    if (!admin) {
      // 회원: 본인 티켓만 · 이 앱에서 접수한 것만
      const { data, error } = await db
        .from("cs_tickets")
        .select("*")
        .eq("user_id", auth.user.id)
        .eq("app_name", APP_NAME)
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) return err("cs_query_failed", error.message, 500);
      return json({ ok: true, isAdmin: false, tickets: (data ?? []) as TicketRow[] });
    }

    // 관리자: 전체 목록 + 필터
    let query = db.from("cs_tickets").select("*").order("created_at", { ascending: false }).limit(500);
    if (appParam && (APP_NAMES as readonly string[]).includes(appParam)) query = query.eq("app_name", appParam);
    if (categoryParam && (CATEGORIES as readonly string[]).includes(categoryParam)) query = query.eq("category", categoryParam);
    if (statusParam && (STATUSES as readonly string[]).includes(statusParam)) query = query.eq("status", statusParam);
    if (onlyUnanswered) query = query.eq("status", "open");
    const { data, error } = await query;
    if (error) return err("cs_query_failed", error.message, 500);

    // 필터와 무관한 전체 현황(탭 배지용)
    const { data: allRows, error: countErr } = await db
      .from("cs_tickets")
      .select("status,category,app_name")
      .limit(2000);
    if (countErr) return err("cs_query_failed", countErr.message, 500);
    const counts = {
      total: 0,
      open: 0,
      answered: 0,
      closed: 0,
      policy: 0,
      qa: 0,
      bug: 0,
      "ai-mixmaster": 0,
      "k-aimusic": 0,
    };
    for (const r of (allRows ?? []) as { status: string; category: string; app_name: string }[]) {
      counts.total += 1;
      if (r.status in counts) (counts as Record<string, number>)[r.status] += 1;
      if (r.category in counts) (counts as Record<string, number>)[r.category] += 1;
      if (r.app_name in counts) (counts as Record<string, number>)[r.app_name] += 1;
    }

    return json({ ok: true, isAdmin: true, tickets: (data ?? []) as TicketRow[], counts });
  } catch (e) {
    return err("cs_query_failed", (e as Error).message, 500);
  }
}

/** POST /api/cs — 로그인 회원 문의·정책의견 접수 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  const body = await readBody(req);
  const category = String(body.category ?? "").trim();
  const title = String(body.title ?? "").trim();
  const content = String(body.content ?? "").trim();
  // 이 앱의 API 는 app_name 을 ai-mixmaster 로 고정한다 (다른 앱 이름을 보내도 무시).
  const requestedApp = body.app_name == null ? APP_NAME : String(body.app_name).trim();
  if (requestedApp !== APP_NAME) {
    return err("cs_app_mismatch", "이 문의는 AI MIX MASTERING 앱에서 접수할 수 없습니다.", 400);
  }
  if (!(CATEGORIES as readonly string[]).includes(category)) {
    return err("cs_category", "문의 유형을 골라 주세요.", 400);
  }
  if (!title || title.length > 200) {
    return err("cs_title", "제목을 1~200자로 입력해 주세요.", 400);
  }
  if (!content || content.length > 5000) {
    return err("cs_content", "내용을 1~5000자로 입력해 주세요.", 400);
  }

  try {
    const db = getServiceClient();
    /* 출시 조건 1: 회원당 하루 상한(10건)을 advisory lock 안에서 확인하고 insert (aimm_cs_insert_limited) */
    const { data: insData, error: insErr } = await db.rpc("aimm_cs_insert_limited", {
      p_user: auth.user.id,
      p_email: auth.user.email,
      p_category: category,
      p_title: title,
      p_content: content,
      p_daily_limit: CS_DAILY_LIMIT,
    });
    if (insErr) return err("cs_insert_failed", insErr.message, 500);
    const ins = (insData ?? {}) as { decision?: string; id?: string; count?: number; limit?: number };
    if (ins.decision === "rate_limited") {
      return err(
        "cs_rate_limited",
        "오늘 접수할 수 있는 문의 수를 넘었습니다. 내일 다시 시도해 주세요.",
        429,
        { limit: CS_DAILY_LIMIT },
        { count: ins.count ?? 0, limit: ins.limit ?? CS_DAILY_LIMIT },
      );
    }
    if (ins.decision !== "inserted" || !ins.id) return err("cs_insert_failed", "문의를 접수하지 못했습니다.", 500);
    const { data, error } = await db.from("cs_tickets").select("*").eq("id", ins.id).single();
    if (error) return err("cs_insert_failed", error.message, 500);

    /* 접수 직후 AI 자동응답 — 어떤 실패에도 티켓 등록 자체는 성공으로 돌려준다. */
    let ticket = data as TicketRow;
    let aiMode: "answer" | "ack" | "none" = "none";
    let aiProvider: string | null = null;
    let aiModel: string | null = null;
    try {
      const ai = await generateCsAiReply({ category, title, content });
      if (ai.ok) {
        const nowIso = new Date().toISOString();
        const updates =
          ai.mode === "answer"
            ? {
                admin_reply: CS_AI_AUTO_PREFIX + ai.reply,
                status: "answered",
                replied_at: nowIso,
                reported_to_owner: true,
              }
            : {
                admin_reply: CS_AI_ACK_PREFIX + ai.reply,
                status: "open",
                replied_at: nowIso,
                reported_to_owner: false,
              };
        const { data: updated, error: upErr } = await db
          .from("cs_tickets")
          .update(updates)
          .eq("id", ticket.id)
          .select("*")
          .maybeSingle();
        if (upErr) {
          console.error("[api/cs] AI 응답 저장 실패:", upErr.message);
        } else if (updated) {
          ticket = updated as TicketRow;
          aiMode = ai.mode;
          aiProvider = ai.provider;
          aiModel = ai.model;
        }
      } else {
        console.error("[api/cs] AI 응답 생성 실패:", ai.reason);
      }
    } catch (e) {
      console.error("[api/cs] AI 응답 처리 오류:", (e as Error).message);
    }

    return json(
      { ok: true, ticket, ai: { mode: aiMode, provider: aiProvider, model: aiModel } },
      { status: 201 },
    );
  } catch (e) {
    return err("cs_insert_failed", (e as Error).message, 500);
  }
}

/** PATCH /api/cs — 관리자 전용 답변 작성 · 상태 변경 */
export async function PATCH(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  if (!(await isAdminUser(auth.user))) {
    return err("admin_only", "관리자만 답변할 수 있습니다.", 403);
  }

  const body = await readBody(req);
  if (!isUuid(body.id)) return err("cs_id", "티켓 번호가 올바르지 않습니다.", 400);
  const id = body.id;

  const updates: Record<string, unknown> = {};
  const hasReply = Object.prototype.hasOwnProperty.call(body, "admin_reply");
  let replyText: string | null = null;
  if (hasReply) {
    if (body.admin_reply !== null && typeof body.admin_reply !== "string") {
      return err("cs_reply", "답변 내용이 올바르지 않습니다.", 400);
    }
    replyText = typeof body.admin_reply === "string" ? body.admin_reply.trim() : "";
    if (replyText && replyText.length > 5000) {
      return err("cs_reply", "답변은 5000자 이하로 입력해 주세요.", 400);
    }
    updates.admin_reply = replyText || null;
    updates.replied_at = replyText ? new Date().toISOString() : null;
  }

  if (Object.prototype.hasOwnProperty.call(body, "status")) {
    const status = String(body.status ?? "").trim();
    if (!(STATUSES as readonly string[]).includes(status)) {
      return err("cs_status", "상태 값이 올바르지 않습니다.", 400);
    }
    updates.status = status;
  } else if (hasReply) {
    // 답변을 저장하면 기본으로 '답변완료', 답변을 비우면 '미답변'으로 돌린다.
    updates.status = replyText ? "answered" : "open";
  }

  if (Object.prototype.hasOwnProperty.call(body, "reported_to_owner")) {
    if (typeof body.reported_to_owner !== "boolean") {
      return err("cs_flag", "보고 여부 값이 올바르지 않습니다.", 400);
    }
    updates.reported_to_owner = body.reported_to_owner;
  }

  if (Object.keys(updates).length === 0) {
    return err("cs_empty", "변경할 내용이 없습니다.", 400);
  }

  try {
    const db = getServiceClient();
    if (updates.status === "answered") {
      // 답변 본문 없이 '답변완료'로 바꾸지 못하게 한다.
      let reply = typeof updates.admin_reply === "string" ? updates.admin_reply : null;
      if (reply === null) {
        const { data: existing, error: re } = await db
          .from("cs_tickets")
          .select("admin_reply")
          .eq("id", id)
          .maybeSingle();
        if (re) return err("cs_update_failed", re.message, 500);
        reply = ((existing as { admin_reply?: string | null } | null)?.admin_reply ?? "").trim() || null;
      }
      if (!reply) return err("cs_reply_required", "답변 내용을 입력해 주세요.", 400);
      if (!updates.replied_at) updates.replied_at = new Date().toISOString();
    }

    const { data, error } = await db.from("cs_tickets").update(updates).eq("id", id).select("*").maybeSingle();
    if (error) return err("cs_update_failed", error.message, 500);
    if (!data) return err("cs_not_found", "티켓을 찾을 수 없습니다.", 404);
    return json({ ok: true, ticket: data as TicketRow });
  } catch (e) {
    return err("cs_update_failed", (e as Error).message, 500);
  }
}
