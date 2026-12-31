import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { env } from "@/lib/env";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const OPENAI_MODEL = "gpt-6-luna";
const CLAUDE_MODEL = "claude-haiku-4-5-20251001";
/** 전체 응답 예산 — maxDuration(30s) 안에서 주 공급자 실패 시 백업 공급자까지 시도한다. */
const TOTAL_BUDGET_MS = 27000;
/** 주 공급자 1차 시도 상한 — 백업 공급자가 쓸 시간을 남겨 둔다. */
const PRIMARY_ATTEMPT_CAP_MS = 16000;

const MONTHLY_LIMITS = { free: 5, starter: 50, pro: 150 } as const;
/** AI 작사 분당 상한 (출시 조건 1 — 회원당 1분에 이 횟수까지) */
const LYRICS_RATE_PER_MIN = 5;
type PlanId = keyof typeof MONTHLY_LIMITS;

const LANGS = ["ko", "en", "ja", "zh", "es"] as const;
type LangId = (typeof LANGS)[number];

type Provider = "claude" | "openai";
type LyricsData = { title: string; lyrics: string; style_prompt: string };
type ProviderSuccess = { provider: Provider; model: string; data: LyricsData };
type ProviderFailure = { provider: Provider; status?: number; reason: string };

const GENRE_LABELS: Record<string, string> = {
  kpop: "K-POP / dance pop",
  ballad: "Korean emotional ballad",
  rockballad: "Korean rock ballad",
  indie: "Korean indie rock",
  trot: "Korean trot / semi-trot",
  hiphop: "Hip-hop R&B",
  bandrock: "modern rock band",
  citypop: "city pop / synthwave",
  edm: "EDM house",
  folk: "acoustic folk",
  ccm: "CCM worship",
  jazzost: "jazz drama OST",
  lofi: "lo-fi chillhop",
};

const MOOD_LABELS: Record<string, string> = {
  breakup: "bittersweet breakup, melancholic longing",
  romance: "fluttering romance, warm affection",
  hope: "hopeful, uplifting encouragement",
  party: "energetic party, festive high energy",
  dreamy: "dreamy midnight, introspective shimmer",
  epic: "epic cinematic, grand sweeping emotion",
};

const VOCAL_LABELS: Record<string, string> = {
  female: "female lead vocal",
  male: "male lead vocal",
  duet: "male and female duet with harmonies",
  power: "powerful belting vocal with strong vibrato",
  husky: "husky soulful smoky vocal",
  clear: "clear pure airy vocal",
  instr: "instrumental (no vocals)",
};

const LANG_NAMES: Record<LangId, string> = {
  ko: "Korean (한국어)",
  en: "English",
  ja: "Japanese (日本語)",
  zh: "Mandarin Chinese (中文)",
  es: "Spanish (Español)",
};

/** Suno v6 스타일 프롬프트 첫머리에 붙는 가창 언어 태그 */
const SUNO_LANG_TAGS: Record<LangId, string> = {
  ko: "sung in Korean",
  en: "sung in English",
  ja: "sung in Japanese",
  zh: "sung in Mandarin Chinese",
  es: "sung in Spanish",
};

type PlanInfo = {
  plan: PlanId | "admin";
  role: string;
  limit: number | null;
  unlimited: boolean;
};

/**
 * 실제 공유 Supabase 프로젝트에는 별도 profiles 테이블이 없고,
 * auth.users 생성 트리거가 public.users(id, email, display_name, plan, role)를 만든다.
 *  · role === 'admin' 또는 saver308@gmail.com → 무제한
 *  · plan: pro(150) / starter(50) / free(5)
 * 공유 users.plan 은 K-AI MUSIC 요금제 enum(free/general/silver/gold/...)도 함께 쓰므로
 * pro/starter 값과 silver/gold/general 도 같은 등급으로 받아 준다.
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
    .from("aimm_lyrics_runs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("month", month)
    .eq("charged", true);
  if (error) throw new Error(`aimm_lyrics_runs 월 집계 실패: ${error.message}`);
  return count ?? 0;
}

function usagePayload(plan: PlanInfo, used: number) {
  return {
    used,
    limit: plan.unlimited ? null : plan.limit,
    remaining: plan.unlimited ? null : Math.max(0, (plan.limit ?? 0) - used),
    unlimited: plan.unlimited,
    plan: plan.plan,
  };
}

function systemPrompt(lang: LangId): string {
  const koreanRules =
    lang === "ko"
      ? `
KOREAN LYRIC RULES (MUST FOLLOW):
- Every sung lyric line must be 8–12 Hangul syllables (meta tags and parenthetical cues excluded).
- Minimize 겹받침 and consecutive final consonants (받침); prefer open syllables that Suno can sing cleanly.
- Write numbers and abbreviations out in Hangul words, never digits or English letters (e.g. "세 시", "스물다섯").
- Use natural spoken-Korean word order and concrete, specific images — no generic clichés.`
      : `Write natural, singable ${LANG_NAMES[lang]} lyrics with concrete imagery, fresh metaphors, and no clichés.`;

  return `You are a professional songwriter and Suno v6 prompt engineer.
Write ONE completely new, unique, poetic and moving full-length song in the requested language.
Never reuse a known song's lyrics or standard cliché lines; invent concrete images and a distinct point of view.

SUNO V6 PRODUCTION META-TAGS (these exact bracketed tags must appear in the lyrics, each on its own line):
[Intro: ...]
[Verse 1: intimate close-mic vocal]
[Pre-Chorus: rising tension]
[Chorus: layered harmonies, soaring vocal]
[Verse 2: ...]
[Bridge: stripped down]
[Final Chorus: full intensity]
[Outro: clean ending]
- Put the full section order: Intro → Verse 1 → Pre-Chorus → Chorus → Verse 2 → Pre-Chorus → Chorus → Bridge → Final Chorus → Outro.
- Replace the "..." in Intro and Verse 2 with short, genre-appropriate production cues (e.g. [Intro: soft piano], [Verse 2: intimate close-mic vocal]).
- Keep the other bracketed tags exactly as written above.
- Write lyrics only in the requested language (section tags remain in English).
- Keep the complete lyrics under 2,600 characters.

${koreanRules}

SUNO V6 STYLE PROMPT (style_prompt) — write this for the SAME song:
- ENGLISH ONLY, a single line (no line breaks), comma-separated production descriptors, 120–400 characters.
- No lyrics, no bracketed section tags, no explanations inside it.
- Must include: genre/sub-genre, key instruments, vocal tone and delivery, arrangement/build, tempo with a numeric BPM (e.g. 96 BPM), and mixing/texture tags.
- Must match the requested genre, moods, vocal, tempo, story/keywords and clean-mix setting.
- Start with the sung-language tag (e.g. "sung in Korean, ...") for vocal tracks, or "instrumental, no vocals, ..." for instrumental.

OUTPUT FORMAT:
Return ONLY valid JSON with exactly three keys:
{"title": "short poetic title in the requested language", "lyrics": "full lyrics with \\n line breaks and the bracketed section tags", "style_prompt": "English Suno v6 style prompt, 120–400 characters"}
No markdown, no explanation, no extra keys.`;
}

function buildUserPrompt(input: {
  genre: string;
  moods: string[];
  vocal: string;
  tempo: string;
  story: string;
  lang: LangId;
  cleanMix: boolean;
}): string {
  const genreLabel = GENRE_LABELS[input.genre] || input.genre || "pop";
  const moodLabels = input.moods
    .map((m) => MOOD_LABELS[m] || m)
    .filter(Boolean);
  const vocalLabel = VOCAL_LABELS[input.vocal] || input.vocal || "lead vocal";
  return [
    "Create a completely new song with these settings:",
    `- Lyrics language: ${LANG_NAMES[input.lang]} (${input.lang}) — all sung words must be in this language.`,
    `- Genre: ${input.genre} (${genreLabel})`,
    `- Mood: ${moodLabels.length ? moodLabels.join("; ") : "expressive and heartfelt"}`,
    `- Vocal: ${input.vocal} (${vocalLabel})`,
    `- Tempo: ${input.tempo}`,
    `- Master-friendly clean mix: ${input.cleanMix ? "yes — clean studio mix, crisp vocal separation, balanced low-end" : "no preference"}`,
    `- Story / keywords: ${input.story || "a fresh, poetic story fitting the mood above"}`,
    `- Style prompt start tag: ${input.vocal === "instr" ? "instrumental, no vocals" : SUNO_LANG_TAGS[input.lang]}`,
    `- Variation seed: ${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    "",
    "Write the complete lyrics now with all required Suno v6 section tags.",
    "Also write style_prompt: ONE English line (120–400 characters, comma-separated) describing the instruments, vocal tone, arrangement, a numeric BPM (e.g. 96 BPM) and mixing tags that fit these exact settings and story — no lyrics inside.",
    "Return only the JSON object with title, lyrics and style_prompt.",
  ].join("\n");
}

function parseModelJson(content: string): LyricsData | null {
  let text = content.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  type Raw = { title?: unknown; lyrics?: unknown; style_prompt?: unknown; stylePrompt?: unknown };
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
  if (!obj) return null;
  const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 140) : "";
  const lyrics = typeof obj.lyrics === "string" ? obj.lyrics.trim() : "";
  if (!lyrics) return null;
  /* style_prompt 는 있으면 함께 반환하고, 모델이 빠뜨려도 빈 문자열로 기존처럼 동작한다. */
  const rawStyle = typeof obj.style_prompt === "string" ? obj.style_prompt : (typeof obj.stylePrompt === "string" ? obj.stylePrompt : "");
  let style_prompt = rawStyle.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/i, "").trim();
  if (style_prompt.length > 600) style_prompt = style_prompt.slice(0, 600).trim();
  return { title: title || "AI 맞춤 가사", lyrics, style_prompt };
}

/** 요청 body.provider → 'claude' | 'openai'. 값이 없거나 알 수 없으면 화면 기본값과 같은 'claude'. */
function normalizeProvider(raw: unknown): Provider {
  const p = String(raw ?? "").trim().toLowerCase();
  if (p === "openai" || p === "gpt" || p === "chatgpt") return "openai";
  if (p === "claude" || p === "anthropic") return "claude";
  return "claude";
}

async function callOpenaiLyrics(
  apiKey: string,
  prompts: { system: string; user: string },
  timeoutMs: number,
): Promise<ProviderSuccess | ProviderFailure> {
  type OpenAiResponse = {
    choices?: { message?: { content?: string } }[];
    error?: { message?: string };
  };
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_completion_tokens: 2000, // 긴 곡(최대 2,600자 ≈ 1,900토큰) 잘림 방지 — K-AI MUSIC과 동일
        reasoning_effort: "none",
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
      console.error("[api/lyrics] OpenAI error:", res.status, msg.slice(0, 300));
      return { provider: "openai", status: res.status, reason: msg.slice(0, 300) };
    }
    const content = apiJson?.choices?.[0]?.message?.content ?? "";
    const parsed = parseModelJson(content);
    if (!parsed) {
      console.error("[api/lyrics] invalid OpenAI output:", content.slice(0, 200));
      return { provider: "openai", reason: "invalid model output" };
    }
    return { provider: "openai", model: OPENAI_MODEL, data: parsed };
  } catch (e) {
    const error = e as Error;
    console.error("[api/lyrics] OpenAI request failed:", error?.name || "Error", String(error?.message || "").slice(0, 200));
    return { provider: "openai", reason: String(error?.message || "network error").slice(0, 300) };
  }
}

async function callClaudeLyrics(
  apiKey: string,
  prompts: { system: string; user: string },
  timeoutMs: number,
): Promise<ProviderSuccess | ProviderFailure> {
  type ClaudeResponse = {
    content?: { type?: string; text?: string }[];
    error?: { type?: string; message?: string };
    stop_reason?: string;
  };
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
        max_tokens: 3000, // 긴 곡(최대 2,600자 ≈ 1,900토큰) 잘림 방지 — K-AI MUSIC과 동일
        temperature: 0.88,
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
      console.error("[api/lyrics] Claude error:", res.status, msg.slice(0, 300));
      return { provider: "claude", status: res.status, reason: msg.slice(0, 300) };
    }
    const content = (apiJson?.content ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
    const parsed = parseModelJson(content);
    if (!parsed) {
      console.error("[api/lyrics] invalid Claude output:", content.slice(0, 200));
      return { provider: "claude", reason: "invalid model output" };
    }
    return { provider: "claude", model: CLAUDE_MODEL, data: parsed };
  } catch (e) {
    const error = e as Error;
    console.error("[api/lyrics] Claude request failed:", error?.name || "Error", String(error?.message || "").slice(0, 200));
    return { provider: "claude", reason: String(error?.message || "network error").slice(0, 300) };
  }
}

export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const plan = await resolvePlan(auth.user);
    const month = monthKst();
    const used = await countUsed(auth.user.id, month);
    return json({ ok: true, month, ...usagePayload(plan, used) });
  } catch (e) {
    return err("lyrics_usage_failed", (e as Error).message, 500);
  }
}

export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const body = await readBody(req);
    const genre = String(body.genre ?? "kpop").trim().slice(0, 40) || "kpop";
    const moodsRaw = Array.isArray(body.moods) ? body.moods : [];
    const moods = moodsRaw
      .map((x) => String(x).trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 8);
    const vocal = String(body.vocal ?? "female").trim().slice(0, 40) || "female";
    const tempo = String(body.tempo ?? "default").trim().slice(0, 20) || "default";
    const story = String(body.story ?? "").trim().slice(0, 300);
    const langRaw = String(body.lang ?? "ko").trim().toLowerCase();
    const lang: LangId = (LANGS as readonly string[]).includes(langRaw) ? (langRaw as LangId) : "ko";
    const cleanMix = body.cleanMix !== false;
    const requested = normalizeProvider(body.provider);

    const plan = await resolvePlan(auth.user);
    const month = monthKst();
    const db = getServiceClient();

    /* 출시 조건 1: 월 한도 + 분당 상한을 회원별 advisory lock 안에서 확인하고 기록 자리를 먼저 예약한다.
       동시에 여러 요청이 와도 한도를 넘겨 AI 호출이 나가지 않는다. (성공 시 채우고 실패 시 지운다) */
    const { data: resvData, error: resvErr } = await db.rpc("aimm_reserve_lyrics", {
      p_user: auth.user.id,
      p_month: month,
      p_limit: plan.unlimited ? 0 : (plan.limit ?? 0),
      p_unlimited: plan.unlimited,
      p_rate_per_min: LYRICS_RATE_PER_MIN,
      p_genre: genre,
      p_mood: moods.join(", "),
      p_lang: lang,
      p_theme: story || null,
    });
    if (resvErr) {
      return err("lyrics_record_failed", `AI 작사 사용량 확인 실패: ${resvErr.message}`, 500);
    }
    const resv = (resvData ?? {}) as { decision?: string; id?: string; used?: number; limit?: number };
    if (resv.decision === "rate_limited") {
      return err(
        "rate_limited",
        "AI 작사 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
        429,
        { per_min: LYRICS_RATE_PER_MIN },
        { usage: usagePayload(plan, resv.used ?? 0) },
      );
    }
    if (resv.decision === "quota_exhausted") {
      return err(
        "quota_exhausted",
        `이번 달 AI 맞춤 작사 한도(${plan.limit}회)를 모두 사용했습니다.`,
        429,
        { n: plan.limit },
        { usage: usagePayload(plan, resv.used ?? 0) },
      );
    }
    if (resv.decision !== "reserved" || !resv.id) {
      return err("lyrics_record_failed", "AI 작사 사용량을 확인할 수 없습니다.", 500);
    }
    const reserveId = resv.id;
    const releaseReservation = async () => {
      try {
        await db.from("aimm_lyrics_runs").delete().eq("id", reserveId).eq("user_id", auth.user.id);
      } catch {
        /* 예약 해제 실패 — 다음 요청의 한도에 남을 수 있으나 응답은 원래 오류를 그대로 돌려준다 */
      }
    };

    const prompts = {
      system: systemPrompt(lang),
      user: buildUserPrompt({ genre, moods, vocal, tempo, story, lang, cleanMix }),
    };

    /* 선택한 공급자를 먼저 시도하고, 실패(키 없음·네트워크·429·5xx·타임아웃·파싱 실패)하면
       다른 공급자로 자동 백업한다. 전체 예산(TOTAL_BUDGET_MS) 안에서만 시도한다. */
    const startedAt = Date.now();
    const order: Provider[] = requested === "claude" ? ["claude", "openai"] : ["openai", "claude"];
    let success: ProviderSuccess | null = null;
    let lastFailure: ProviderFailure | null = null;
    let missingKeys = 0;
    const tried: string[] = [];

    for (let i = 0; i < order.length; i++) {
      const provider = order[i];
      const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 1500) {
        console.error("[api/lyrics] budget exhausted before", provider);
        break;
      }
      const timeoutMs = i === 0 ? Math.min(remaining, PRIMARY_ATTEMPT_CAP_MS) : remaining;
      const apiKey = provider === "claude" ? env.anthropicApiKey : env.openaiApiKey;
      if (!apiKey) {
        missingKeys += 1;
        console.error(`[api/lyrics] ${provider} API key is missing — trying backup provider if available`);
        lastFailure = { provider, reason: "missing api key" };
        continue;
      }
      tried.push(provider);
      const out =
        provider === "claude"
          ? await callClaudeLyrics(apiKey, prompts, timeoutMs)
          : await callOpenaiLyrics(apiKey, prompts, timeoutMs);
      if ("data" in out) {
        success = out;
        break;
      }
      lastFailure = out;
    }

    if (!success) {
      await releaseReservation();
      if (missingKeys === order.length) {
        return err("lyrics_unconfigured", "AI 작사 API 키가 서버에 설정되지 않았습니다.", 500);
      }
      return err("lyrics_failed", "AI 작사 요청에 실패했습니다.", 502, undefined, {
        upstream: lastFailure?.status ?? null,
        tried,
      });
    }

    const fallback = success.provider !== requested;
    const parsed = success.data;

    const { error: insErr } = await db
      .from("aimm_lyrics_runs")
      .update({ model: success.model, provider: success.provider, fallback, charged: true })
      .eq("id", reserveId)
      .eq("user_id", auth.user.id);
    if (insErr) {
      await releaseReservation();
      return err("lyrics_record_failed", `AI 작사 기록 저장 실패: ${insErr.message}`, 500);
    }

    const newUsed = resv.used ?? (await countUsed(auth.user.id, month));
    return json({
      ok: true,
      title: parsed.title,
      lyrics: parsed.lyrics,
      style_prompt: parsed.style_prompt || "",
      provider_requested: requested,
      provider_used: success.provider,
      fallback,
      model_used: success.model,
      usage: usagePayload(plan, newUsed),
    });
  } catch (e) {
    return err("lyrics_failed", (e as Error).message || "AI 작사 요청에 실패했습니다.", 500);
  }
}
