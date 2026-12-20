import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary, getTrackRevisionState, FREE_RERENDERS_PER_TRACK } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import {
  normalizeTrackHash,
  normalizeFeatures,
  disallowedFeatures,
  requiredPlanFor,
  makeRenderTicket,
  RENDER_TICKET_TTL_MIN,
  MAX_PENDING_RENDER_TICKETS,
  PENDING_TICKET_WINDOW_MIN,
} from "@/lib/plan-features";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/run/local/authorize — 브라우저 렌더를 시작하기 전 서버 사전 허가.
 *   · 설문 게이트(survey.required) → 403 survey_required
 *   · 월 한도(used >= limit, 관리자 예외) → 402 quota_exhausted
 *   · 요청한 유료 기능(plan_features)이 서버 기준 betaActive()·플랜 권한 밖이면 → 403 plan_locked
 *   · 최근 1시간 안에 발급만 되고 기록되지 않은 티켓이 10개 이상이면 → 429 too_many_pending_renders (관리자 제외)
 *   · 같은 달 같은 곡(track_hash)의 무료 재렌더(곡당 월 10회 이내) → 통과(repeat:true, charged:false)
 *   · bypass:true(‘원본 유지’ 저장) → 한도·설문 게이트 없이 통과(charged:false)
 *   · 통과 시 public.aimm_render_tickets 에 1회용 티켓 행을 만들고 응답에 ticket 을 돌려준다.
 *       티켓에는 user_id·track_hash·bypass·plan_features 가 묶이며, 완료 후
 *       /api/run/local(recordLocalRun)이 ticket 을 대조·소비한다.
 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  const user = auth.user;

  try {
    const body = await readBody(req);
    const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);
    const bypass = body.bypass === true || body.bypass === "true" || body.bypass === 1;
    const features = normalizeFeatures(body.plan_features ?? body.planFeatures ?? body.features);

    const summary = await getUsageSummary(user.id);
    const month = summary.month;
    const beta = summary.beta;
    const plan = "free";
    const admin = isAdminEmail(user.email);
    const usage = { month, used: summary.used, limit: summary.limit, total: summary.total };

    /* 유료 기능 권한 검사 — 베타 중에는 전 기능 허용, 베타 후에는 플랜 기준 */
    const blocked = disallowedFeatures(features, beta, plan);
    if (blocked.length) {
      const need = requiredPlanFor(blocked);
      return err(
        "plan_locked",
        `${need === "pro" ? "Pro" : "Starter"} 플랜에서 쓸 수 있는 기능입니다.`,
        403,
        { plan: need === "pro" ? "Pro" : "Starter", feature: blocked[0] },
        { required: need, features: blocked, beta, plan, usage },
      );
    }

    const db = getServiceClient();

    /* 남용 방지 — 최근 1시간 안에 발급만 되고 기록(used)되지 않은 미완료 티켓이 일정 횟수 이상이면 잠시 차단 */
    if (!admin) {
      const since = new Date(Date.now() - PENDING_TICKET_WINDOW_MIN * 60 * 1000).toISOString();
      const { count: pending, error: pe } = await db
        .from("aimm_render_tickets")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("status", "issued")
        .gte("created_at", since);
      if (pe) throw new Error(`aimm_render_tickets 미완료 조회 실패: ${pe.message}`);
      if ((pending ?? 0) >= MAX_PENDING_RENDER_TICKETS) {
        return err(
          "too_many_pending_renders",
          "이전 작업 기록이 완료되지 않아 잠시 후 다시 시도해 주세요.",
          429,
          { limit: MAX_PENDING_RENDER_TICKETS },
          { pending: pending ?? 0, limit: MAX_PENDING_RENDER_TICKETS, window_minutes: PENDING_TICKET_WINDOW_MIN },
        );
      }
    }

    /* 1회용 렌더 허가 티켓 발급 — 소유자·곡 지문·bypass·유료 기능 목록을 묶고 30분간 유효하다 */
    const issueTicket = async (): Promise<string> => {
      const ticket = makeRenderTicket();
      const expiresAt = new Date(Date.now() + RENDER_TICKET_TTL_MIN * 60 * 1000).toISOString();
      const { error } = await db.from("aimm_render_tickets").insert({
        ticket,
        user_id: user.id,
        track_hash: trackHash,
        bypass,
        plan_features: features,
        status: "issued",
        expires_at: expiresAt,
      });
      if (error) throw new Error(`렌더 허가 티켓 발급 실패: ${error.message}`);
      return ticket;
    };
    const ticketMeta = () => ({ ticket_expires_in: RENDER_TICKET_TTL_MIN * 60 });

    /* ‘원본 유지’(bypass) 저장: 곡 수 한도·설문 게이트 없이 통과(기록 단계에서도 차감 없음) */
    if (bypass) {
      const ticket = await issueTicket();
      return json({
        ok: true,
        authorized: true,
        charged: false,
        bypass: true,
        repeat: false,
        ticket,
        ...ticketMeta(),
        beta,
        plan,
        isAdmin: admin,
        usage,
        survey: summary.survey,
      });
    }

    /* 같은 달 같은 곡(track_hash)의 무료 재렌더(곡당 월 10회 이내) → 설문·한도와 무관하게 통과 */
    const rev = trackHash ? await getTrackRevisionState(user.id, month, trackHash) : null;
    if (rev && rev.repeatAllowed) {
      const ticket = await issueTicket();
      return json({
        ok: true,
        authorized: true,
        charged: false,
        bypass: false,
        repeat: true,
        ticket,
        ...ticketMeta(),
        free_rerender_limit: FREE_RERENDERS_PER_TRACK,
        free_left: Math.max(0, rev.freeLeft - 1),
        beta,
        plan,
        isAdmin: admin,
        usage,
        survey: summary.survey,
      });
    }

    /* 설문 게이트 — 누적 2회 뒤 3번째 실행 전 1회 응답 필수 */
    if (summary.survey.required) {
      return err(
        "survey_required",
        "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
        403,
        undefined,
        {
          survey_required: true,
          usage: summary.total,
          threshold: summary.survey.threshold,
          survey: summary.survey,
          quota: { used: summary.used, limit: summary.limit },
        },
      );
    }

    /* 월 한도(관리자 예외) */
    if (!admin && summary.used >= summary.limit) {
      return err(
        "quota_exhausted",
        `이번 달 한도(${summary.limit}곡)를 모두 사용했습니다.`,
        402,
        { n: summary.limit },
        { quota: { used: summary.used, limit: summary.limit }, usage, beta, plan },
      );
    }

    const ticket = await issueTicket();
    return json({
      ok: true,
      authorized: true,
      charged: true,
      bypass: false,
      repeat: false,
      ticket,
      ...ticketMeta(),
      free_rerender_limit: FREE_RERENDERS_PER_TRACK,
      free_left: null,
      beta,
      plan,
      isAdmin: admin,
      usage,
      survey: summary.survey,
    });
  } catch (e) {
    return err("authorize_failed", (e as Error).message, 500);
  }
}
