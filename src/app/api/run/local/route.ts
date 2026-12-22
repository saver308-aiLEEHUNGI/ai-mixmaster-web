import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary, FREE_RERENDERS_PER_TRACK } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";
import { parseContrib, aimRunProofHash } from "@/lib/contrib";
import { betaActive, monthLimit, SURVEY_AFTER } from "@/lib/beta";
import {
  normalizeTrackHash,
  normalizeTicket,
  normalizeFeatures,
  disallowedFeatures,
  requiredPlanFor,
} from "@/lib/plan-features";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 클라이언트가 보낸 멱등 키(run_id) 정규화 — 허용 문자·길이를 제한해 임의 문자열 저장을 막는다. */
function normalizeRunId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_.:-]{8,80}$/.test(v)) return null;
  return v;
}

interface RenderTicketRow {
  ticket: string;
  user_id: string;
  track_hash: string | null;
  bypass: boolean | null;
  plan_features: unknown;
  status: string;
  expires_at: string;
}

interface LocalCharge {
  decision?: string;
  run_id?: string | null;
  proof_hash?: string | null;
  track_hash?: string | null;
  created_at?: string | null;
  charged?: boolean;
  used?: number;
  limit?: number;
  total?: number;
  threshold?: number;
  free_left?: number;
  rerender_limit_exceeded?: boolean;
}

/**
 * POST /api/run/local — 브라우저(기기 안) 렌더 1회 완료 기록. 월 한도·설문 게이트를 서버가 강제한다.
 *   · 1회용 렌더 허가 티켓(body.ticket) 대조:
 *       - 없음/미존재/타인/만료 → 403 invalid_render_ticket
 *         (단, run_id 멱등 재시도는 티켓 검사보다 먼저 기존 성공 응답을 돌려준다)
 *       - 이미 사용된 티켓(다른 run_id 로 재사용) → 409 ticket_already_used
 *       - 티켓의 plan_features 가 현재 서버 기준(beta + plan) 밖이면 → 403 plan_locked
 *       - 요청 track_hash 가 티켓과 다르면 → 400 ticket_track_mismatch
 *       - 정상 기록 후 티켓을 status='used', used_at=now(), run_id 로 소비한다
 *   · run_id 멱등: 이미 기록된 run_id → 차감 없이 { ok:true, idempotent:true }
 *   · 곡 단위 차감(track_hash): 같은 달에 같은 곡을 다시 렌더하면 무료 재렌더 행(charged:false)을 남기고
 *       곡당 월 10회까지 추가 차감 없이 허용 → { ok:true, repeat:true, charged:false }
 *       최초 1회 차감(charged:true) + 무료 재렌더 10회(charged:false) = 총 11회까지 무차감.
 *       무료 재렌더 10회를 넘기면 새 곡처럼 1곡을 차감한다(charged:true 행 추가).
 *   · bypass:true (‘원본 유지’ 저장): 월 곡 수 한도(used)를 차감하지 않도록 charged:false로 기록만 한다.
 *       이 행은 무료 재렌더 10회 집계에 섞이지 않도록 track_hash 없이 남긴다.
 *   · 사운드 디렉팅(인간 기여) 기록: track_title·contrib_summary·contrib_detail·manual_count 를
 *       같은 행에 저장하고, 서버 시각(created_at)과 함께 SHA-256 proof_hash 를 생성해 저장한다.
 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const body = await readBody(req);
    const runId = normalizeRunId(body.run_id ?? body.runId ?? body.idempotency_key);
    const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);
    const contrib = parseContrib(body);
    const db = getServiceClient();
    const month = monthKst();

    /* 같은 run_id 의 기록이 이미 있으면 한도·게이트·티켓 검사보다 먼저 성공으로 돌려준다
       (차감 후 한도가 찬 상태에서 재시도해도 실패로 보이지 않게) */
    const findExisting = async () => {
      if (!runId) return null;
      const { data, error } = await db
        .from("aimm_runs")
        .select("id, proof_hash")
        .eq("user_id", auth.user.id)
        .eq("run_id", runId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return (data as { id: string; proof_hash?: string | null } | null) ?? null;
    };
    const usageResponse = async (extra: Record<string, unknown>) => {
      const s0 = await getUsageSummary(auth.user.id);
      return json({
        ok: true,
        ...extra,
        free_rerender_limit: FREE_RERENDERS_PER_TRACK,
        usage: { used: s0.used, limit: s0.limit, total: s0.total, month },
      });
    };
    const idempotentResponse = async (proof?: string | null) =>
      await usageResponse({ idempotent: true, ...(proof ? { proof_hash: proof } : {}) });
    const existing0 = await findExisting();
    if (existing0) return await idempotentResponse(existing0.proof_hash);

    /* ---------- 1회용 렌더 허가 티켓 대조 (authorize 가 발급한 행) ---------- */
    const ticketStr = normalizeTicket(body.ticket ?? body.renderTicket ?? body.render_ticket);
    const invalidTicket = () =>
      err("invalid_render_ticket", "렌더 허가 티켓이 없거나 만료되었습니다. 다시 실행해 주세요.", 403);
    if (!ticketStr) return invalidTicket();
    const { data: ticketData, error: tErr } = await db
      .from("aimm_render_tickets")
      .select("ticket,user_id,track_hash,bypass,plan_features,status,expires_at")
      .eq("ticket", ticketStr)
      .maybeSingle();
    if (tErr) throw new Error(`aimm_render_tickets 조회 실패: ${tErr.message}`);
    const ticket = (ticketData as RenderTicketRow | null) ?? null;
    if (!ticket) return invalidTicket();
    if (ticket.user_id !== auth.user.id) return invalidTicket();
    if (ticket.status === "used") {
      return err("ticket_already_used", "이미 사용한 렌더 허가 티켓입니다. 다시 실행해 주세요.", 409, undefined, {
        ticket: ticket.ticket,
      });
    }
    if (ticket.status !== "issued") return invalidTicket();
    if (!ticket.expires_at || new Date(ticket.expires_at).getTime() <= Date.now()) return invalidTicket();

    /* 티켓에 묶인 유료 기능을 현재 서버 기준(betaActive + 플랜)으로 다시 대조 */
    const beta = betaActive();
    const plan = "free";
    const ticketFeatures = normalizeFeatures(ticket.plan_features);
    const blocked = disallowedFeatures(ticketFeatures, beta, plan);
    if (blocked.length) {
      const need = requiredPlanFor(blocked);
      return err(
        "plan_locked",
        `${need === "pro" ? "Pro" : "Starter"} 플랜에서 쓸 수 있는 기능입니다.`,
        403,
        { plan: need === "pro" ? "Pro" : "Starter", feature: blocked[0] },
        { required: need, features: blocked, beta, plan },
      );
    }

    /* 곡 지문 대조 — authorize 때의 곡과 완료 기록의 곡이 다르면 거절 */
    const ticketTrackHash = ticket.track_hash || "";
    const requestTrackHash = trackHash || "";
    if (ticketTrackHash !== requestTrackHash) {
      return err("ticket_track_mismatch", "곡 정보가 렌더 허가와 일치하지 않습니다. 다시 실행해 주세요.", 400, undefined, {
        ticket_track_hash: ticketTrackHash,
        request_track_hash: requestTrackHash,
      });
    }

    /* 허가 내용은 티켓을 따른다 (원본 유지 bypass 여부) */
    const bypass = !!ticket.bypass;

    /* 정상 기록 뒤 티켓 소비 — issued 상태일 때만 used 로 바꾼다 */
    const markTicketUsed = async () => {
      const { error } = await db
        .from("aimm_render_tickets")
        .update({ status: "used", used_at: new Date().toISOString(), run_id: runId })
        .eq("ticket", ticket.ticket)
        .eq("status", "issued");
      if (error) console.error("[render-ticket] mark used failed:", error.message);
    };

    /* ---------- 출시 조건 1: 검사·기록을 회원별 advisory lock 안에서 원자적으로 (aimm_charge_local) ---------- */
    const { data: chargeData, error: chargeErr } = await db.rpc("aimm_charge_local", {
      p_user: auth.user.id,
      p_month: month,
      p_track_hash: trackHash,
      p_bypass: bypass,
      p_run_id: runId,
      p_limit: monthLimit(),
      p_survey_threshold: SURVEY_AFTER,
      p_admin: isAdminEmail(auth.user.email),
      p_fields: {
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        manual_count: contrib.manual_count,
      },
    });
    if (chargeErr) return err("run_failed", `사용량 기록 실패: ${chargeErr.message}`, 500);
    const charge = (chargeData ?? {}) as LocalCharge;
    if (charge.decision === "idempotent") {
      return await usageResponse({ idempotent: true, ...(charge.proof_hash ? { proof_hash: charge.proof_hash } : {}) });
    }
    if (charge.decision === "survey_required") {
      return err("survey_required", "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.", 409, undefined, {
        survey_required: true,
        usage: charge.total ?? 0,
        threshold: charge.threshold ?? SURVEY_AFTER,
      });
    }
    if (charge.decision === "quota_exhausted") {
      const lim = charge.limit ?? monthLimit();
      return err("quota_exhausted", `이번 달 한도(${lim}곡)를 모두 사용했습니다.`, 429, { n: lim }, { quota: { used: charge.used ?? 0, limit: lim } });
    }
    if (charge.decision !== "charged" && charge.decision !== "repeat" && charge.decision !== "bypass") {
      return err("run_failed", "사용량 기록을 확인할 수 없습니다.", 500);
    }

    /* 새 행의 위변조 방지 지문 — 함수가 확정한 created_at·track_hash 로 계산해 채운다 */
    let proof: string | null = null;
    if (charge.run_id && charge.created_at) {
      proof = aimRunProofHash({
        user_id: auth.user.id,
        track_hash: charge.track_hash ?? null,
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        created_at: charge.created_at,
      });
      await db.from("aimm_runs").update({ proof_hash: proof }).eq("id", charge.run_id);
    }
    await markTicketUsed();

    if (charge.decision === "bypass") {
      return await usageResponse({ repeat: false, charged: false, bypass: true, proof_hash: proof });
    }
    if (charge.decision === "repeat") {
      return await usageResponse({
        repeat: true,
        charged: false,
        free_left: charge.free_left ?? 0,
        proof_hash: proof,
      });
    }
    return await usageResponse({
      charged: true,
      repeat: false,
      rerender_limit_exceeded: Boolean(charge.rerender_limit_exceeded),
      proof_hash: proof,
    });
  } catch (e) {
    return err("run_failed", (e as Error).message, 500);
  }
}
