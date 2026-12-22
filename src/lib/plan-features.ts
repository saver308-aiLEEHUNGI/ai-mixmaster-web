/**
 * 유료 기능(플랜 권한) 공통 규칙 — authorize · run/local 두 라우트가 같은 기준을 쓴다.
 *   bit24·console·match(Match EQ) → Starter 이상
 *   stems·sessions → Pro
 * 베타 기간(betaActive)에는 Free 포함 모든 로그인 회원에게 전 기능이 열린다.
 */
export const FEATURE_REQ: Record<string, "starter" | "pro"> = {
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
export function normalizeFeatures(raw: unknown): string[] {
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
export function disallowedFeatures(features: string[], beta: boolean, plan: string): string[] {
  if (beta) return [];
  /* 현재 유료 플랜(Starter·Pro)은 아직 판매 전 — 서버 /api/me 와 같이 로그인 회원은 Free 기준이다. */
  const planRank: Record<string, number> = { free: 0, starter: 1, pro: 2 };
  const have = planRank[plan] ?? 0;
  return features.filter((f) => (planRank[FEATURE_REQ[f]] ?? 2) > have);
}

/** 막힌 기능 목록에서 필요한 최소 플랜을 고른다 (pro → starter) */
export function requiredPlanFor(blocked: string[]): "starter" | "pro" {
  return blocked.reduce<"starter" | "pro">(
    (acc, f) => (FEATURE_REQ[f] === "pro" ? "pro" : acc),
    FEATURE_REQ[blocked[0]] ?? "starter",
  );
}

/** 곡 지문(track_hash) 정규화 — authorize · run/local 공통 규칙 */
export function normalizeTrackHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) return null;
  return v;
}

/** 1회용 렌더 허가 티켓 상수 */
export const RENDER_TICKET_TTL_MIN = 30;
export const MAX_PENDING_RENDER_TICKETS = 10;
export const PENDING_TICKET_WINDOW_MIN = 60;

/** 1회용 렌더 허가 티켓 문자열 (rt_ + 24바이트 base64url) */
export function makeRenderTicket(): string {
  // Edge 런타임이 아닌 Node 런타임에서만 쓰인다 (두 라우트 모두 runtime = "nodejs")
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64url = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return "rt_" + b64url;
}

/** 클라이언트가 보낸 ticket 문자열 정규화 */
export function normalizeTicket(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(v)) return null;
  return v;
}

/**
 * GPU 경로에서 요청된 유료 기능 코드 추정 (⑫ job·dispatch 플랜 권한 검사용).
 *   · 24bit → bit24, 화면 eq_bands(값이 하나라도 0 이 아니면) → console,
 *     stem_mode → stems, sessions → sessions, match 플래그 → match
 *   · body.plan_features / features 가 있으면 함께 포함한다.
 * 베타 기간에는 disallowedFeatures 가 항상 [] 이므로 아무 제한도 없다.
 */
export function gpuRequestedFeatures(opts: {
  bitDepth?: unknown;
  settings?: unknown;
  features?: unknown;
}): string[] {
  const out: string[] = [];
  const add = (f: string) => {
    if (!out.includes(f)) out.push(f);
  };
  for (const f of normalizeFeatures(opts.features)) add(f);
  if (Number(opts.bitDepth) === 24) add("bit24");
  const s = opts.settings;
  if (s && typeof s === "object" && !Array.isArray(s)) {
    const o = s as Record<string, unknown>;
    if (Array.isArray(o.eq_bands) && o.eq_bands.some((v) => Number(v) !== 0)) add("console");
    if (o.stem_mode === true || o.stem_mode === "true") add("stems");
    if (Array.isArray(o.sessions) && o.sessions.some((v) => typeof v === "number" && v > -59)) add("sessions");
    if (o.match === true || o.match_eq === true || o.matchEq === true) add("match");
  }
  return out;
}
