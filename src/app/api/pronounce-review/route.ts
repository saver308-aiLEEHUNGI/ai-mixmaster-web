import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { env } from "@/lib/env";
import { json, err } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/* ============================================================================
   /api/pronounce-review — 선택형 AI 정밀 교정 (발음·독음/문맥 판정)
   · suno-pronounce-fixer(정적 도메인)의 "✨ AI 정밀 독음/문맥 교정" 버튼과
     AI MIX MASTERING 본체(Suno 가사 모달)의 "✨ AI 발음·독음 정밀 점검" 버튼이 호출한다.
   · 의미 보존: 가사 단어·뜻·뉘앙스는 바꾸지 않고 Suno 보컬 발음 판정만 돌려준다.
   · 공급자: Claude(claude-haiku-4-5-20251001) 주 → OpenAI(gpt-4o-mini) 자동 백업.
   · 인증 필수(resolveAuth) · CORS 허용 Origin 2개만 · 분당 5회 · 월 한도
     free 5 / starter 50 / pro 150 (AI 맞춤 작사와 별도 한도, aimm_pronounce_runs)
   · 가사 원문은 DB에 저장하지 않는다(언어·줄 수·글자 수·공급자만 기록).
   ========================================================================== */

const CLAUDE_MODEL = "claude-haiku-4-5-20251001";
const OPENAI_MODEL = "gpt-4o-mini";
/** 전체 응답 예산 — 주 공급자 실패 시 백업 공급자까지 시도한다. */
const TOTAL_BUDGET_MS = 27000;
const PRIMARY_ATTEMPT_CAP_MS = 16000;

const MONTHLY_LIMITS = { free: 5, starter: 50, pro: 150 } as const;
/** 회원당 1분에 이 횟수까지 (DB advisory lock 안에서 원자적으로 검사) */
const PRONOUNCE_RATE_PER_MIN = 5;

const MAX_LINES = 30;
const MAX_LINE_CHARS = 200;
const MAX_TOTAL_CHARS = 1500;
const MAX_BODY_BYTES = 24000;

/** CORS 허용 Origin — 와일드카드 금지, 정확히 이 2개만 */
const ALLOWED_ORIGINS = new Set<string>([
  "https://suno-pronounce-fixer.vercel.app",
  "https://ai-mixmaster-web.vercel.app",
]);

type PlanId = keyof typeof MONTHLY_LIMITS;
const LANGS = ["ja", "zh", "en", "es"] as const;
type ReviewLang = (typeof LANGS)[number];

type Provider = "claude" | "openai";
type ReviewItem = {
  idx: number;
  original: string;
  suggested: string;
  reading: string;
  note: string;
  confidence: number;
};
type ProviderSuccess = { provider: Provider; model: string; items: ReviewItem[] };
type ProviderFailure = { provider: Provider; status?: number; reason: string };

/* ------------------------------------------------------------------ CORS -- */

function corsHeaders(origin: string | null): Record<string, string> {
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function withCors(res: NextResponse, origin: string | null): NextResponse {
  const headers = corsHeaders(origin);
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  return res;
}

function respond(req: Request, res: NextResponse): NextResponse {
  return withCors(res, req.headers.get("origin"));
}

/** 허용되지 않은 Origin이 붙은 브라우저 요청은 서버에서도 차단한다(ACAO 헤더 없음). */
function originBlocked(req: Request): boolean {
  const origin = req.headers.get("origin");
  return Boolean(origin) && !ALLOWED_ORIGINS.has(origin as string);
}

export async function OPTIONS(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
  }
  return new NextResponse(null, { status: 403, headers: { Vary: "Origin" } });
}

/* ------------------------------------------------------------------ plan -- */

type PlanInfo = {
  plan: PlanId | "admin";
  role: string;
  limit: number | null;
  unlimited: boolean;
};

/**
 * 실제 공유 Supabase 프로젝트에는 별도 profiles 테이블이 없고,
 * auth.users 생성 트리거가 public.users(id, email, display_name, plan, role)를 만든다.
 * AI 맞춤 작사(/api/lyrics)와 같은 요금제 매핑을 쓴다.
 */
function normalizePlan(raw: string): PlanId {
  const p = raw.trim().toLowerCase();
  if (p === "pro" || p === "gold") return "pro";
  if (p === "starter" || p === "silver" || p === "general") return "starter";
  return "free";
}

async function resolvePlan(user: { id: string; email: string }): Promise<PlanInfo> {
  if (isAdminEmail(user.email)) {
    return { plan: "admin", role: "admin", limit: null, unlimited: true };
  }
  const db = getServiceClient();
  const { data, error } = await db
    .from("users")
    .select("plan,role")
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw new Error(`users 요금제 조회 실패: ${error.message}`);
  const row = (data ?? null) as { plan?: unknown; role?: unknown } | null;
  const role = String(row?.role ?? "member").toLowerCase();
  if (role === "admin") {
    return { plan: "admin", role: "admin", limit: null, unlimited: true };
  }
  const plan = normalizePlan(String(row?.plan ?? "free"));
  return { plan, role, limit: MONTHLY_LIMITS[plan], unlimited: false };
}

async function countUsed(userId: string, month: string): Promise<number> {
  const db = getServiceClient();
  const { count, error } = await db
    .from("aimm_pronounce_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("month", month)
    .eq("charged", true);
  if (error) throw new Error(`aimm_pronounce_runs 월 집계 실패: ${error.message}`);
  return count ?? 0;
}

function quotaPayload(plan: PlanInfo, used: number) {
  return {
    used,
    limit: plan.unlimited ? null : plan.limit,
    remaining: plan.unlimited ? null : Math.max(0, (plan.limit ?? 0) - used),
    unlimited: plan.unlimited,
    plan: plan.plan,
  };
}

/* -------------------------------------------------------------- validation -- */

const lineSchema = z.object({
  idx: z.number().int().min(1).max(100000),
  text: z.string().min(1).max(MAX_LINE_CHARS),
});

const bodySchema = z.object({
  lang: z.enum(LANGS),
  lines: z.array(lineSchema).min(1).max(MAX_LINES),
});

type ValidLine = { idx: number; text: string };

function validateBody(raw: unknown): { ok: true; lang: ReviewLang; lines: ValidLine[] } | { ok: false; message: string; issues?: unknown } {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const p0 = String(first?.path?.[0] ?? "");
    const p1 = String(first?.path?.[1] ?? "");
    let message = "입력값을 확인해 주세요.";
    if (p0 === "lang") message = "lang 은 ja, zh, en, es 중 하나여야 합니다.";
    else if (p0 === "lines" && p1 === "text") message = `각 줄 text 는 1~${MAX_LINE_CHARS}자여야 합니다.`;
    else if (p0 === "lines" && p1 === "idx") message = "각 줄의 idx 는 1 이상의 정수여야 합니다.";
    else if (p0 === "lines") message = `lines 는 1~${MAX_LINES}줄이어야 합니다. (각 줄 1~${MAX_LINE_CHARS}자)`;
    return {
      ok: false,
      message,
      issues: parsed.error.flatten(),
    };
  }
  const lang = parsed.data.lang;
  const lines: ValidLine[] = [];
  const seen = new Set<number>();
  let total = 0;
  for (const l of parsed.data.lines) {
    const text = l.text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
    if (!text) return { ok: false, message: "빈 줄은 전송할 수 없습니다." };
    if (text.length > MAX_LINE_CHARS) {
      return { ok: false, message: `각 줄은 ${MAX_LINE_CHARS}자 이하만 보낼 수 있습니다.` };
    }
    if (seen.has(l.idx)) return { ok: false, message: "줄 번호(idx)가 중복되었습니다." };
    seen.add(l.idx);
    total += text.length;
    if (total > MAX_TOTAL_CHARS) {
      return { ok: false, message: `전체 글자 수는 ${MAX_TOTAL_CHARS}자 이하여야 합니다.` };
    }
    lines.push({ idx: l.idx, text });
  }
  if (lines.length < 1 || lines.length > MAX_LINES) {
    return { ok: false, message: `lines 는 1~${MAX_LINES}줄이어야 합니다.` };
  }
  return { ok: true, lang, lines };
}

/* ---------------------------------------------------------------- prompts -- */

const LANG_RULE: Record<ReviewLang, string> = {
  ja: `Language: Japanese (ja).
- suggested: rewrite the FULL line for singing with EVERY kanji word replaced by its contextually correct hiragana/katakana reading. No kanji may remain in suggested: convert all kanji, including kanji inside number+counter expressions (e.g. 君→きみ, 名前→なまえ, 呼ぶ→よぶ, 1人→ひとり, 月光→げっこう). Keep the same words, particles, okurigana, punctuation and meaning; never paraphrase, translate, drop or add words. Digits with no kanji may stay as written only if they are standalone numbers — still prefer reading them in kana when a counter follows. If the line has no kanji at all, return the original line unchanged.
- reading: compact memo of the key kanji readings in the line (e.g. "名前→なまえ, 呼ぶ→よぶ, 1人→ひとり").
- note: one short Korean sentence explaining the chosen reading (ambiguity, 熟字訓, 人名, 数字+助数詞 etc.). Write the Korean sentence in Hangul only — never mix Hangul into a Japanese word (write 요ぶ X, write よぶ or '요부' in Hangul O).`,
  zh: `Language: Mandarin Chinese (zh).
- suggested: keep the original Hanzi characters EXACTLY as written (meaning and wording must never change). You may ONLY add spaces between words to help rhythm; otherwise suggested = original. Do not replace a character with a homophone.
- reading: full-line Hanyu Pinyin with tone marks for the correct contextual readings (resolve polyphones, e.g. 长→cháng, 乐→lè, 还→hái, 弹→tán, 着→zhe). Use spaces between words and keep punctuation.
- note: one short Korean sentence naming the polyphones you resolved and why.`,
  en: `Language: English (en).
- suggested: ALWAYS return the original line unchanged (suggested = original). Never respell or rewrite words.
- reading: pronunciation hints ONLY for ambiguous words in the line — homographs/heteronyms and stress: e.g. "read → /riːd/ (현재형 리드), wind → /wɪnd/ (명사 바람)". Skip unambiguous words.
- note: one short Korean sentence about the context reading.`,
  es: `Language: Spanish (es).
- suggested: original line unchanged, EXCEPT that colloquial abbreviations may be expanded to their standard spelling (e.g. pa' → para, q' → que, p'al → para el, toy → estoy). Never change any other word.
- reading: brief notes on stress, sinalefa (vowel linking), diaeresis, or ambiguous letters (ll, r/rr, j, g, c, z, silent h) that matter for singing.
- note: one short Korean sentence.`,
};

function systemPrompt(lang: ReviewLang): string {
  return `You are a meticulous pronunciation coach for Suno AI vocal synthesis.
You NEVER rewrite lyrics: the words, meaning, tense, nuance and imagery must stay exactly as the writer intended. You only judge how the given line should be read aloud in context.

TASK: For every input line, return exactly one item that helps Suno sing the line with the correct pronunciation.

OUTPUT FORMAT — return ONLY one valid JSON object, no markdown fences, no commentary, no extra keys:
{"items":[{"idx":<same integer idx as input>,"suggested":"<candidate text for the Suno lyrics as defined below>","reading":"<pronunciation hint>","note":"<short Korean explanation>","confidence":<number 0..1>}]}
- Include exactly one item for EVERY input line, in input order, with the same idx.
- Do NOT include an "original" field: the server already has the input line for each idx.
- confidence: 0..1 (how sure you are of the contextual reading).

${LANG_RULE[lang]}`;
}

function userPrompt(lang: ReviewLang, lines: ValidLine[]): string {
  return [
    `Lyrics language: ${lang}.`,
    "Judge the contextual reading of these lyric lines and return the JSON object now:",
    JSON.stringify({ lang, lines }),
  ].join("\n");
}

/* ------------------------------------------------------------- AI provider -- */

type ChatPrompts = { system: string; user: string };

async function callClaude(
  apiKey: string,
  prompts: ChatPrompts,
  lang: ReviewLang,
  lines: ValidLine[],
  timeoutMs: number,
): Promise<ProviderSuccess | ProviderFailure> {
  type ClaudeResponse = { content?: { type?: string; text?: string }[]; error?: { message?: string } };
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 2400,
        temperature: 0.1,
        system: prompts.system,
        messages: [{ role: "user", content: prompts.user }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let apiJson: ClaudeResponse | null = null;
    try {
      apiJson = JSON.parse(raw) as ClaudeResponse;
    } catch {
      apiJson = null;
    }
    if (!res.ok) {
      const msg = apiJson?.error?.message || `Anthropic HTTP ${res.status}`;
      console.error("[api/pronounce-review] Claude error:", res.status, msg.slice(0, 300));
      return { provider: "claude", status: res.status, reason: msg.slice(0, 300) };
    }
    const content = (apiJson?.content ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
    const items = parseReviewJson(content, lang, lines);
    if (!items) {
      console.error("[api/pronounce-review] invalid Claude output:", content.slice(0, 200));
      return { provider: "claude", reason: "invalid model output" };
    }
    return { provider: "claude", model: CLAUDE_MODEL, items };
  } catch (e) {
    const error = e as Error;
    console.error("[api/pronounce-review] Claude request failed:", error?.name || "Error", String(error?.message || "").slice(0, 200));
    return { provider: "claude", reason: String(error?.message || "network error").slice(0, 300) };
  }
}

async function callOpenai(
  apiKey: string,
  prompts: ChatPrompts,
  lang: ReviewLang,
  lines: ValidLine[],
  timeoutMs: number,
): Promise<ProviderSuccess | ProviderFailure> {
  type OpenAiResponse = { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: 0.1,
        max_tokens: 2400,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: prompts.system },
          { role: "user", content: prompts.user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let apiJson: OpenAiResponse | null = null;
    try {
      apiJson = JSON.parse(raw) as OpenAiResponse;
    } catch {
      apiJson = null;
    }
    if (!res.ok) {
      const msg = apiJson?.error?.message || `OpenAI HTTP ${res.status}`;
      console.error("[api/pronounce-review] OpenAI error:", res.status, msg.slice(0, 300));
      return { provider: "openai", status: res.status, reason: msg.slice(0, 300) };
    }
    const content = apiJson?.choices?.[0]?.message?.content ?? "";
    const items = parseReviewJson(content, lang, lines);
    if (!items) {
      console.error("[api/pronounce-review] invalid OpenAI output:", content.slice(0, 200));
      return { provider: "openai", reason: "invalid model output" };
    }
    return { provider: "openai", model: OPENAI_MODEL, items };
  } catch (e) {
    const error = e as Error;
    console.error("[api/pronounce-review] OpenAI request failed:", error?.name || "Error", String(error?.message || "").slice(0, 200));
    return { provider: "openai", reason: String(error?.message || "network error").slice(0, 300) };
  }
}

/* -------------------------------------------------------------- AI output -- */

function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, max);
}

function stripForCompare(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
}

/** 스페인어 구어 약어 → 표준 철자 전개 (의미 보존 검증용) */
function expandSpanishAbbrev(s: string): string {
  return s
    .replace(/\bp['’]al\b/gi, "para el")
    .replace(/(^|\s)pa['’](?=\s|$)/gi, "$1para")
    .replace(/(^|\s)q['’](?=\s|$)/gi, "$1que")
    .replace(/\btoy\b/gi, "estoy");
}

/**
 * 일본어 의미 보존 검사 — 한자·숫자 구간만 히라가나/가타카나/장음 독음으로 바뀌고,
 * 나머지 가나·문자 문맥은 원문과 그대로 일치해야 통과한다. 숫자 구간은 그대로 남겨도 허용한다.
 *  例: 君の名前を呼ぶ → きみのなまえをよぶ (통과) / → さよならもう会わない (차단)
 *     100の愛 → 100のあい (통과 · 숫자 유지 허용)
 * v8: 가변 정규식 백트래킹(긴 한자 입력에서 수초~폭발)을 없애고 동적 Set(위치 집합)으로 판정한다 — O(n)급.
 */
function jaKeepsText(original: string, suggested: string): boolean {
  const clean = (s: string) => s.replace(/[\s\p{P}\p{S}]/gu, "");
  const src = clean(original), out = clean(suggested);
  const parts = src.split(/([\u3400-\u9FFF々ヶ0-9０-９]+)/u);
  const kana = /^[ぁ-ゖァ-ヺー]$/u;
  let ends = new Set<number>([0]);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const next = new Set<number>();
    for (const at of ends) {
      if (i % 2) {
        for (let k = 0; k < p.length * 5 + 2 && at + k < out.length && kana.test(out[at + k]); k++) next.add(at + k + 1);
        if (/^[0-9０-９]+$/.test(p) && out.startsWith(p, at)) next.add(at + p.length); // 숫자 유지 허용
      } else if (out.startsWith(p, at)) next.add(at + p.length);
    }
    if (!next.size) return false;
    ends = next;
  }
  return ends.has(out.length);
}

/**
 * 의미 보존 안전장치 — 모델이 규칙을 어기고 단어/한자를 바꾼 경우 원문으로 되돌린다.
 *  · ja: 한자·숫자 구간만 가나 독음 변환 허용 (jaKeepsText로 문맥 보존 강제)
 *  · zh: 한자 유지, 공백/구두점만 허용
 *  · en: 항상 원문 유지
 *  · es: 표준 철자 약어 전개만 허용
 */
function guardSuggested(lang: ReviewLang, original: string, suggestedRaw: string): string {
  const suggested = suggestedRaw.replace(/\n+/g, " ").trim();
  if (!suggested) return original;
  if (lang === "en") return original;
  if (lang === "zh") {
    if (suggested.length > original.length + 16) return original;
    if (stripForCompare(suggested) !== stripForCompare(original)) return original;
    return suggested;
  }
  if (lang === "es") {
    if (suggested.length > original.length + 24) return original;
    if (stripForCompare(expandSpanishAbbrev(original)) !== stripForCompare(suggested)) return original;
    return suggested;
  }
  // ja
  if (/[\uAC00-\uD7A3]/.test(suggested)) return original;
  if (suggested.length > original.length * 3 + 24) return original;
  if (!jaKeepsText(original, suggested)) return original;
  return suggested;
}

function parseReviewJson(content: string, lang: ReviewLang, requested: ValidLine[]): ReviewItem[] | null {
  let text = content.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  type RawItem = { idx?: unknown; suggested?: unknown; reading?: unknown; note?: unknown; confidence?: unknown };
  type Raw = { items?: unknown };
  const tryParse = (s: string): Raw | null => {
    try {
      const o = JSON.parse(s);
      return o && typeof o === "object" ? (o as Raw) : null;
    } catch {
      return null;
    }
  };
  let obj = tryParse(text);
  if (!obj) {
    const a = text.indexOf("{");
    const b = text.lastIndexOf("}");
    if (a >= 0 && b > a) obj = tryParse(text.slice(a, b + 1));
  }
  if (!obj || !Array.isArray(obj.items)) return null;

  const byIdx = new Map(requested.map((l) => [l.idx, l]));
  const out = new Map<number, ReviewItem>();
  for (const raw of obj.items as RawItem[]) {
    if (!raw || typeof raw !== "object") continue;
    const idx = Number(raw.idx);
    if (!Number.isInteger(idx) || !byIdx.has(idx) || out.has(idx)) continue;
    const original = byIdx.get(idx)!.text;
    const suggested = guardSuggested(lang, original, cleanText(raw.suggested, 520));
    const reading = cleanText(raw.reading, 320);
    const note = cleanText(raw.note, 320);
    let conf = typeof raw.confidence === "number" ? raw.confidence : Number(raw.confidence);
    if (!Number.isFinite(conf)) conf = 0.5;
    conf = Math.max(0, Math.min(1, conf));
    out.set(idx, {
      idx,
      original,
      suggested: suggested || original,
      reading,
      note,
      confidence: Math.round(conf * 100) / 100,
    });
  }
  if (out.size === 0) return null;
  // 입력 순서대로 정렬해 돌려준다
  return requested.map((l) => out.get(l.idx)).filter((x): x is ReviewItem => Boolean(x));
}

/* ----------------------------------------------------------------- route -- */

export async function POST(req: Request) {
  const origin = req.headers.get("origin");

  if (originBlocked(req)) {
    return withCors(err("origin_not_allowed", "허용되지 않은 출처의 요청입니다.", 403), origin);
  }

  /* 1) 인증 필수 — 비로그인 401 (CORS 허용 Origin에는 헤더를 붙여 브라우저가 읽게 한다) */
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") {
    return respond(req, err("unauthorized", "로그인이 필요합니다.", 401));
  }

  /* 2) Content-Type 확인 + 안전한 JSON 파싱 */
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    return respond(req, err("unsupported_media_type", "Content-Type 은 application/json 이어야 합니다.", 400));
  }
  const lenHeader = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(lenHeader) && lenHeader > MAX_BODY_BYTES) {
    return respond(req, err("validation_error", "요청 본문이 너무 큽니다.", 422));
  }
  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return respond(req, err("invalid_json", "요청 본문을 읽을 수 없습니다.", 400));
  }
  if (rawText.length > MAX_BODY_BYTES) {
    return respond(req, err("validation_error", "요청 본문이 너무 큽니다.", 422));
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawText);
  } catch {
    return respond(req, err("invalid_json", "JSON 본문을 해석할 수 없습니다.", 400));
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return respond(req, err("validation_error", "JSON 객체를 보내 주세요.", 422));
  }

  /* 3) 입력 크기·형식 엄격 검증 */
  const v = validateBody(parsedRaw);
  if (!v.ok) {
    return respond(req, err("validation_error", v.message, 422, undefined, v.issues ? { issues: v.issues } : undefined));
  }
  const { lang, lines } = v;
  const totalChars = lines.reduce((n, l) => n + l.text.length, 0);

  try {
    const plan = await resolvePlan(auth.user);
    const month = monthKst();
    const db = getServiceClient();

    /* 4) DB 기반 원자적 한도/레이트리밋 — aimm_reserve_pronounce (advisory lock) */
    const { data: resvData, error: resvErr } = await db.rpc("aimm_reserve_pronounce", {
      p_user: auth.user.id,
      p_month: month,
      p_limit: plan.unlimited ? 0 : (plan.limit ?? 0),
      p_unlimited: plan.unlimited,
      p_rate_per_min: PRONOUNCE_RATE_PER_MIN,
      p_lang: lang,
      p_line_count: lines.length,
      p_char_count: totalChars,
    });
    if (resvErr) {
      console.error("[api/pronounce-review] reserve failed:", resvErr.message);
      return respond(req, err("pronounce_record_failed", "AI 정밀 교정 사용량 확인에 실패했습니다.", 500));
    }
    const resv = (resvData ?? {}) as { decision?: string; id?: string; used?: number; limit?: number };
    if (resv.decision === "rate_limited") {
      return respond(
        req,
        err(
          "rate_limited",
          "AI 정밀 교정 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
          429,
          { per_min: PRONOUNCE_RATE_PER_MIN },
          { quota: quotaPayload(plan, resv.used ?? 0) },
        ),
      );
    }
    if (resv.decision === "quota_exhausted") {
      return respond(
        req,
        err(
          "quota_exhausted",
          `이번 달 AI 정밀 교정 한도(${plan.limit}회)를 모두 사용했습니다.`,
          429,
          { n: plan.limit },
          { quota: quotaPayload(plan, resv.used ?? 0) },
        ),
      );
    }
    if (resv.decision !== "reserved" || !resv.id) {
      return respond(req, err("pronounce_record_failed", "AI 정밀 교정 사용량을 확인할 수 없습니다.", 500));
    }
    const reserveId = resv.id;
    /* 실패 시 예약 행을 지우지 않고 charged=false 로 남긴다.
       · 월 한도는 charged=true 만 세므로 차감되지 않는다.
       · 분당 상한(5회/분)과 하루 실패 상한(20회/일, aimm_reserve_pronounce)이
         이 실패 행까지 세므로 반복 실패로 AI 비용을 우회할 수 없다. */
    const releaseReservation = async () => {
      try {
        await db
          .from("aimm_pronounce_runs")
          .update({ charged: false })
          .eq("id", reserveId)
          .eq("user_id", auth.user.id);
      } catch {
        /* 예약 해제 실패 — 다음 요청 한도에 남을 수 있으나 응답은 원래 오류를 그대로 돌려준다 */
      }
    };

    /* 5) 주 공급자 Claude → 실패 시 OpenAI 자동 백업 (전체 시간 예산 안에서)
          긴 가사 응답 잘림을 막기 위해 10줄씩 나눠 병렬 호출하고 items를 합친다. */
    const CHUNK_LINES = 10;
    const chunks: ValidLine[][] = [];
    for (let k = 0; k < lines.length; k += CHUNK_LINES) chunks.push(lines.slice(k, k + CHUNK_LINES));
    const startedAt = Date.now();
    const order: Provider[] = ["claude", "openai"];
    let success: ProviderSuccess | null = null;
    let lastFailure: ProviderFailure | null = null;
    let missingKeys = 0;
    const tried: Provider[] = [];

    for (let i = 0; i < order.length; i++) {
      const provider = order[i];
      const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 1500) {
        console.error("[api/pronounce-review] budget exhausted before", provider);
        break;
      }
      const timeoutMs = i === 0 ? Math.min(remaining, PRIMARY_ATTEMPT_CAP_MS) : remaining;
      const apiKey = provider === "claude" ? env.anthropicApiKey : env.openaiApiKey;
      if (!apiKey) {
        missingKeys += 1;
        lastFailure = { provider, reason: "missing api key" };
        continue;
      }
      tried.push(provider);
      const outs = await Promise.all(
        chunks.map((c) => {
          const p: ChatPrompts = { system: systemPrompt(lang), user: userPrompt(lang, c) };
          return provider === "claude"
            ? callClaude(apiKey, p, lang, c, timeoutMs)
            : callOpenai(apiKey, p, lang, c, timeoutMs);
        }),
      );
      const bad = outs.find((o): o is ProviderFailure => !("items" in o));
      if (!bad) {
        const ok = outs as ProviderSuccess[];
        success = { ...ok[0], items: ok.flatMap((o) => o.items) };
        break;
      }
      lastFailure = bad;
    }

    if (!success) {
      await releaseReservation();
      if (missingKeys === order.length) {
        return respond(req, err("pronounce_unconfigured", "AI 정밀 교정 API 키가 서버에 설정되지 않았습니다.", 500));
      }
      /* 내부 err.message 는 노출하지 않는다 */
      console.error("[api/pronounce-review] all providers failed:", lastFailure?.provider, lastFailure?.reason);
      return respond(
        req,
        err("pronounce_failed", "AI 정밀 교정 요청에 실패했습니다.", 502, undefined, {
          upstream: lastFailure?.status ?? null,
          tried,
        }),
      );
    }

    const fallback = success.provider !== "claude";

    /* 6) 예약 행에 실제 공급자·모델 기록 (실패 시 예약 해제) */
    const { error: updErr } = await db
      .from("aimm_pronounce_runs")
      .update({ model: success.model, provider: success.provider, fallback, charged: true })
      .eq("id", reserveId)
      .eq("user_id", auth.user.id);
    if (updErr) {
      await releaseReservation();
      console.error("[api/pronounce-review] update failed:", updErr.message);
      return respond(req, err("pronounce_record_failed", "AI 정밀 교정 기록 저장에 실패했습니다.", 500));
    }

    const newUsed = resv.used ?? (await countUsed(auth.user.id, month));
    return respond(
      req,
      json({
        ok: true,
        provider: success.provider,
        model: success.model,
        lang,
        items: success.items,
        quota: quotaPayload(plan, newUsed),
      }),
    );
  } catch (e) {
    console.error("[api/pronounce-review] failed:", (e as Error)?.message || "unknown");
    return respond(req, err("pronounce_failed", "AI 정밀 교정 요청에 실패했습니다.", 500));
  }
}
