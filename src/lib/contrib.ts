import crypto from "node:crypto";

/**
 * 사운드 디렉팅(인간 기여) 이력 + 위변조 방지 지문(proof_hash) 공용 헬퍼.
 *   - 클라이언트(public/app.html · mini-app)가 보낸 track_title / contrib_summary /
 *     contrib_detail / manual_count 를 검증·정규화한다.
 *   - proof_hash = SHA-256( 서버 시각 created_at 과 작업 내용을 합친 문자열 ).
 *       · aimm_runs    : user_id + track_hash + track_title + contrib_summary + contrib_detail + created_at
 *       · lyrics_notes : lyrics + edit_ratio + created_at
 */

export interface ContribFields {
  track_title: string | null;
  contrib_summary: string | null;
  contrib_detail: Record<string, unknown> | null;
  manual_count: number;
}

const MAX_DETAIL_CHARS = 16000;

function cleanText(raw: unknown, max: number): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const v = String(raw).replace(/\u0000/g, "").trim();
  if (!v) return null;
  return v.slice(0, max);
}

function cleanDetail(raw: unknown): Record<string, unknown> | null {
  let val: unknown = raw;
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return null;
    try {
      val = JSON.parse(s);
    } catch {
      return null;
    }
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  let json: string;
  try {
    json = JSON.stringify(val);
  } catch {
    return null;
  }
  if (!json || json.length > MAX_DETAIL_CHARS) return null;
  return val as Record<string, unknown>;
}

function cleanCount(raw: unknown): number {
  const n = typeof raw === "number" ? raw : parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(50, Math.round(n)));
}

/** POST 본문에서 사운드 디렉팅 필드 추출 (snake_case · camelCase 모두 허용) */
export function parseContrib(body: Record<string, unknown>): ContribFields {
  const trackTitle = cleanText(body.track_title ?? body.trackTitle, 160);
  const summary = cleanText(body.contrib_summary ?? body.contribSummary, 500);
  const detail = cleanDetail(body.contrib_detail ?? body.contribDetail);
  let manual = cleanCount(body.manual_count ?? body.manualCount);
  if (manual === 0 && detail && typeof detail.manual_count === "number") {
    manual = cleanCount(detail.manual_count);
  }
  return {
    track_title: trackTitle,
    contrib_summary: summary,
    contrib_detail: detail,
    manual_count: detail || summary ? manual : 0,
  };
}

/** proof_hash 계산: 파트를 단위 구분자(0x1F)로 잇고 UTF-8 SHA-256 16진수(64자)를 만든다. */
export function proofHash(parts: unknown[]): string {
  const payload = parts
    .map((p) => {
      if (p === null || p === undefined) return "";
      if (typeof p === "string") return p;
      if (typeof p === "number" || typeof p === "boolean") return String(p);
      try {
        return JSON.stringify(p);
      } catch {
        return String(p);
      }
    })
    .join("\u001f");
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface AimRunProofInput {
  user_id: string;
  track_hash: string | null;
  track_title: string | null;
  contrib_summary: string | null;
  contrib_detail: Record<string, unknown> | null;
  created_at: string;
}

/** aimm_runs 행의 서버 지문 — user_id + track_hash + track_title + contrib_summary + contrib_detail + created_at */
export function aimRunProofHash(v: AimRunProofInput): string {
  return proofHash([
    v.user_id,
    v.track_hash ?? "",
    v.track_title ?? "",
    v.contrib_summary ?? "",
    v.contrib_detail ?? null,
    v.created_at,
  ]);
}

/** lyrics_notes 행의 서버 지문 — lyrics + edit_ratio + created_at */
export function lyricsNoteProofHash(lyrics: string, editRatio: number, createdAt: string): string {
  return proofHash([lyrics, editRatio, createdAt]);
}
