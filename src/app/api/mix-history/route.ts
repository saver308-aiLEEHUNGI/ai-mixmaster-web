import { resolveAuth } from "@/lib/auth";
import { err, json } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RunRow {
  id: string;
  created_at: string;
  track_title: string | null;
  contrib_summary: string | null;
  contrib_detail: Record<string, unknown> | null;
  manual_count: number | null;
  proof_hash: string | null;
}

interface MixHistoryItem {
  id: string;
  created_at: string;
  track_title: string | null;
  genre: string | null;
  target_lufs: number | null;
  bypass: boolean;
  manual_count: number;
  contrib_summary: string | null;
  contrib_detail: Record<string, unknown> | null;
  proof_hash: string | null;
}

function numOrNull(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapRow(row: RunRow): MixHistoryItem {
  const d = row.contrib_detail && typeof row.contrib_detail === "object" ? row.contrib_detail : null;
  const genre = d && typeof d.genre === "string" ? d.genre : null;
  const target = d ? numOrNull(d.target_lufs ?? d.target) : null;
  const bypass = !!(d && d.bypass === true);
  return {
    id: row.id,
    created_at: row.created_at,
    track_title: row.track_title ?? (d && typeof d.track_title === "string" ? d.track_title : null),
    genre,
    target_lufs: target,
    bypass,
    manual_count: typeof row.manual_count === "number" ? row.manual_count : 0,
    contrib_summary: row.contrib_summary,
    contrib_detail: d,
    proof_hash: row.proof_hash || null,
  };
}

/**
 * GET /api/mix-history — 로그인 회원 본인의 사운드 디렉팅(인간 기여) 이력 최근 50건.
 *   aimm_runs 에서 id, created_at, track_title, genre, target_lufs, bypass, manual_count,
 *   contrib_summary, contrib_detail, proof_hash 를 돌려준다.
 *   genre·target_lufs·bypass 는 contrib_detail(jsonb) 안에 함께 저장된 값을 꺼낸다.
 */
export async function GET(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  try {
    const db = getServiceClient();
    const { data, error } = await db
      .from("aimm_runs")
      .select("id, created_at, track_title, contrib_summary, contrib_detail, manual_count, proof_hash")
      .eq("user_id", auth.user.id)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return err("history_query_failed", error.message, 500);
    const history = ((data ?? []) as RunRow[]).map(mapRow);
    return json({ ok: true, count: history.length, history });
  } catch (e) {
    return err("history_query_failed", (e as Error).message, 500);
  }
}
