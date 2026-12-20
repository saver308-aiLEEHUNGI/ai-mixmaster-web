import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { env } from "@/lib/env";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MODEL = "gpt-4o-mini";
const MONTHLY_LIMITS = { free: 5, starter: 50, pro: 150 } as const;
type PlanId = keyof typeof MONTHLY_LIMITS;

const LANGS = ["ko", "en", "ja", "zh", "es"] as const;
type LangId = (typeof LANGS)[number];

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

OUTPUT FORMAT:
Return ONLY valid JSON with exactly two keys:
{"title": "short poetic title in the requested language", "lyrics": "full lyrics with \\n line breaks and the bracketed section tags"}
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
    `- Variation seed: ${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    "",
    "Write the complete lyrics now with all required Suno v6 section tags, and return only the JSON object.",
  ].join("\n");
}

function parseModelJson(content: string): { title: string; lyrics: string } | null {
  let text = content.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const tryParse = (s: string): { title?: unknown; lyrics?: unknown } | null => {
    try {
      const o = JSON.parse(s);
      return o && typeof o === "object" ? (o as { title?: unknown; lyrics?: unknown }) : null;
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
  return { title: title || "AI 맞춤 가사", lyrics };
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

    const plan = await resolvePlan(auth.user);
    const month = monthKst();
    const used = await countUsed(auth.user.id, month);
    if (!plan.unlimited && plan.limit !== null && used >= plan.limit) {
      return err(
        "quota_exhausted",
        `이번 달 AI 맞춤 작사 한도(${plan.limit}회)를 모두 사용했습니다.`,
        429,
        { n: plan.limit },
        { usage: usagePayload(plan, used) },
      );
    }

    const apiKey = env.openaiApiKey;
    if (!apiKey) {
      return err("lyrics_unconfigured", "OpenAI API 키가 서버에 설정되지 않았습니다.", 500);
    }

    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.88,
        max_tokens: 1100,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt(lang) },
          {
            role: "user",
            content: buildUserPrompt({ genre, moods, vocal, tempo, story, lang, cleanMix }),
          },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });

    type OpenAiResponse = {
      choices?: { message?: { content?: string } }[];
      error?: { message?: string };
    };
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
      return err("lyrics_failed", "AI 작사 요청에 실패했습니다.", 502, undefined, {
        upstream: res.status,
      });
    }
    const content = apiJson?.choices?.[0]?.message?.content ?? "";
    const parsed = parseModelJson(content);
    if (!parsed) {
      console.error("[api/lyrics] invalid model output:", content.slice(0, 200));
      return err("lyrics_invalid", "AI가 올바른 가사를 만들지 못했습니다. 다시 시도해 주세요.", 502);
    }

    const db = getServiceClient();
    const { error: insErr } = await db.from("aimm_lyrics_runs").insert({
      user_id: auth.user.id,
      month,
      genre,
      mood: moods.join(","),
      lang,
      theme: story || null,
      model: MODEL,
      charged: true,
    });
    if (insErr) {
      return err("lyrics_record_failed", `AI 작사 기록 저장 실패: ${insErr.message}`, 500);
    }

    const newUsed = used + 1;
    return json({
      ok: true,
      title: parsed.title,
      lyrics: parsed.lyrics,
      usage: usagePayload(plan, newUsed),
    });
  } catch (e) {
    return err("lyrics_failed", (e as Error).message || "AI 작사 요청에 실패했습니다.", 500);
  }
}
