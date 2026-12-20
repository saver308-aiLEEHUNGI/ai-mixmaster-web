import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary, getTrackRevisionState, FREE_RERENDERS_PER_TRACK } from "@/lib/usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 곡 지문(track_hash) 정규화 — /api/run/local 과 동일 규칙 */
function normalizeTrackHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) return null;
  return v;
}

/**
 * 유료 기능(플랜 권한) 정의 — 클라이언트 PLAN_REQ 와 동일한 기준.
 *   bit24·console·match(Match EQ) → Starter 이상
 *   stems·sessions → Pro
 * 베타 기간(betaActive)에는 Free 포함 모든 로그인 회원에게 전 기능이 열린다.
 */
const FEATURE_REQ: Record<string, "starter" | "pro"> = {
  bit24: "starter",
  console: "starter",
  match: "starter",
  stems: "pro",
  sessions: "pro",
};
const FEATURE_ALIASES: Record<string, string> = {
  bit24: "bit24",
  "24bit": "bit24",
  "24-bit": "bit24",
  bit_depth: "bit24",
  console: "console",
  console6: "console",
  "6band": "console",
  match: "match",
  matcheq: "match",
  "match-eq": "match",
  "match_eq": "match",
  refs: "match",
  ref: "match",
  stems: "stems",
  stem: "stems",
  stemmix: "stems",
  sessions: "sessions",
  session: "sessions",
  instruments: "sessions",
};

/** 요청의 plan_features(문자열 배열 또는 객체)를 정규화된 기능 코드 집합으로 변환 */
function normalizeFeatures(raw: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const key = String(v ?? "").trim().toLowerCase().replace(/\s+/g, "");
    const code = FEATURE_ALIASES[key];
    if (code && !out.includes(code)) out.push(code);
  };
  if (Array.isArray(raw)) {
    for (const v of raw) push(v);
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === true || v === 1 || v === "true" || v === "1") push(k);
    }
  } else if (typeof raw === "string") {
    for (const v of raw.split(/[,\s]+/)) push(v);
  }
  return out;
}

/** 서버 기준(betaActive + 플랜)으로 허용되지 않는 기능 코드 목록 */
function disallowedFeatures(features: string[], beta: boolean, plan: string): string[] {
  if (beta) return [];
  /* 현재 유료 플랜(Starter·Pro)은 아직 판매 전 — 서버 /api/me 와 같이 로그인 회원은 Free 기준이다.
     Starter: 24bit·console·Match EQ / Pro: 그 외 stems·sessions 포함 */
  const planRank: Record<string, number> = { free: 0, starter: 1, pro: 2 };
  const have = planRank[plan] ?? 0;
  return features.filter((f) => (planRank[FEATURE_REQ[f]] ?? 2) > have);
}

/**
 * POST /api/run/local/authorize — 브라우저 렌더를 시작하기 전 서버 사전 허가.
 *   · 설문 게이트(survey.required) → 403 survey_required
 *   · 월 한도(used >= limit, 관리자 예외) → 402 quota_exhausted
 *   · 같은 달 같은 곡(track_hash)의 무료 재렌더(곡당 월 10회 이내) → 통과(repeat:true, charged:false)
 *   · bypass:true(‘원본 유지’ 저장) → 한도·설문 게이트 없이 통과(charged:false)
 *   · 요청한 유료 기능(plan_features)이 서버 기준 betaActive()·플랜 권한 밖이면 → 403 plan_locked
 * 실제 차감·기록·proof_hash 생성은 완료 후 /api/run/local(recordLocalRun)이 그대로 담당한다.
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
      const need = blocked.reduce<"starter" | "pro">(
        (acc, f) => (FEATURE_REQ[f] === "pro" ? "pro" : acc),
        FEATURE_REQ[blocked[0]] ?? "starter",
      );
      return err(
        "plan_locked",
        `${need === "pro" ? "Pro" : "Starter"} 플랜에서 쓸 수 있는 기능입니다.`,
        403,
        { plan: need === "pro" ? "Pro" : "Starter", feature: blocked[0] },
        { required: need, features: blocked, beta, plan, usage },
      );
    }

    /* ‘원본 유지’(bypass) 저장: 곡 수 한도·설문 게이트 없이 통과(기록 단계에서도 차감 없음) */
    if (bypass) {
      return json({
        ok: true,
        authorized: true,
        charged: false,
        bypass: true,
        repeat: false,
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
      return json({
        ok: true,
        authorized: true,
        charged: false,
        bypass: false,
        repeat: true,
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

    return json({
      ok: true,
      authorized: true,
      charged: true,
      bypass: false,
      repeat: false,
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
