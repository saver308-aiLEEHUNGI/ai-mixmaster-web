import { z } from "zod";
import { resolveAuth } from "@/lib/auth";
import { err, json, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { lyricsNoteProofHash } from "@/lib/contrib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TABLE = "lyrics_notes";

interface NoteRow {
  id: string;
  user_id: string;
  title: string;
  lyrics: string;
  style_prompt: string;
  exclude_styles: string;
  genre: string | null;
  mood: string | null;
  source: "ai" | "template";
  edit_ratio: number | null;
  proof_hash: string | null;
  created_at: string;
}

interface LyricsNote {
  id: string;
  title: string;
  lyrics: string;
  stylePrompt: string;
  excludeStyles: string;
  genre: string | null;
  mood: string | null;
  source: "ai" | "template";
  editRatio: number;
  proofHash: string | null;
  createdAt: string;
}

function mapNote(row: NoteRow): LyricsNote {
  return {
    id: row.id,
    title: row.title,
    lyrics: row.lyrics ?? "",
    stylePrompt: row.style_prompt ?? "",
    excludeStyles: row.exclude_styles ?? "",
    genre: row.genre,
    mood: row.mood,
    source: row.source === "ai" ? "ai" : "template",
    editRatio: typeof row.edit_ratio === "number" ? row.edit_ratio : 0,
    proofHash: row.proof_hash || null,
    createdAt: row.created_at,
  };
}

const postSchema = z.object({
  title: z.string().trim().min(1, "곡 제목을 입력해 주세요.").max(120, "제목은 120자 이하로 입력해 주세요."),
  lyrics: z.string().trim().min(1, "가사를 먼저 만들어 주세요.").max(12000, "가사는 12000자 이하로 입력해 주세요."),
  stylePrompt: z.string().trim().max(2000, "스타일 프롬프트는 2000자 이하로 입력해 주세요.").optional().default(""),
  excludeStyles: z.string().trim().max(1000, "제외 태그는 1000자 이하로 입력해 주세요.").optional().default(""),
  genre: z.string().trim().max(80).optional().default(""),
  mood: z.string().trim().max(120).optional().default(""),
  source: z.enum(["ai", "template"]).optional().default("template"),
  editRatio: z.coerce.number().int().min(0).max(100).optional().default(0),
});

/** GET /api/lyrics-notes — 본인 내 방 보관함 목록 (K-AI MUSIC 과 공용 lyrics_notes) */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  try {
    const db = getServiceClient();
    const { data, error } = await db
      .from(TABLE)
      .select("id,user_id,title,lyrics,style_prompt,exclude_styles,genre,mood,source,edit_ratio,proof_hash,created_at")
      .eq("user_id", auth.user.id)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return err("notes_query_failed", error.message, 500);
    return json({ ok: true, notes: ((data ?? []) as NoteRow[]).map(mapNote) });
  } catch (e) {
    return err("notes_query_failed", (e as Error).message, 500);
  }
}

/** POST /api/lyrics-notes — 제목·가사·프롬프트를 공용 lyrics_notes 에 저장 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  const raw = await readBody(req);
  const parsed = postSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return err(
      "validation_error",
      first?.message || "입력값을 확인해 주세요.",
      422,
      undefined,
      { issues: parsed.error.flatten() },
    );
  }
  const body = parsed.data;
  try {
    const db = getServiceClient();
    /* 서버 시각(created_at)과 작업 내용(lyrics + edit_ratio + created_at)을 합친 SHA-256 위변조 방지 지문 */
    const createdAt = new Date().toISOString();
    const proof = lyricsNoteProofHash(body.lyrics, body.editRatio, createdAt);
    const { data, error } = await db
      .from(TABLE)
      .insert({
        user_id: auth.user.id,
        title: body.title,
        lyrics: body.lyrics,
        style_prompt: body.stylePrompt,
        exclude_styles: body.excludeStyles,
        genre: body.genre || null,
        mood: body.mood || null,
        source: body.source,
        edit_ratio: body.editRatio,
        created_at: createdAt,
        proof_hash: proof,
      })
      .select("id,user_id,title,lyrics,style_prompt,exclude_styles,genre,mood,source,edit_ratio,proof_hash,created_at")
      .single();
    if (error) return err("notes_insert_failed", error.message, 500);
    return json({ ok: true, note: mapNote(data as NoteRow) }, { status: 201 });
  } catch (e) {
    return err("notes_insert_failed", (e as Error).message, 500);
  }
}

/** DELETE /api/lyrics-notes?id=<uuid> (또는 JSON { id }) — 본인 항목 삭제 */
export async function DELETE(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  const url = new URL(req.url);
  let id = (url.searchParams.get("id") ?? "").trim();
  if (!id) {
    const raw = (await req.json().catch(() => null)) as { id?: unknown } | null;
    if (raw && typeof raw.id === "string") id = raw.id.trim();
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return err("validation_error", "삭제할 항목 번호가 올바르지 않습니다.", 422);
  }
  try {
    const db = getServiceClient();
    const { data, error } = await db
      .from(TABLE)
      .delete()
      .eq("id", id)
      .eq("user_id", auth.user.id)
      .select("id")
      .maybeSingle();
    if (error) return err("notes_delete_failed", error.message, 500);
    if (!data) return err("notes_not_found", "보관함에서 해당 항목을 찾을 수 없습니다.", 404);
    return json({ ok: true, deletedId: (data as { id: string }).id });
  } catch (e) {
    return err("notes_delete_failed", (e as Error).message, 500);
  }
}
