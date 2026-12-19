import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { buildInputKey, buildResultKey, presignPut, monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 200 * 1024 * 1024;

function normalizeTrackHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) return null;
  return v;
}

/** POST /api/job — GPU 작업 생성 + R2 입력 presigned PUT 발급 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  const user = auth.user;

  const body = await readBody(req);
  const filename = String(body.filename ?? "").trim();
  if (!filename || !/\.wav$/i.test(filename)) {
    return err("invalid_file", "WAV 파일만 업로드할 수 있습니다.", 422);
  }
  const size = Number(body.size ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    return err("invalid_file", "파일 크기를 확인할 수 없습니다.", 422);
  }
  if (size > MAX_BYTES) {
    return err("too_large", "200MB 이하 WAV만 베타에서 처리합니다.", 413, { mb: 200 });
  }
  const bit = Number(body.bit_depth) === 16 ? 16 : 24;
  const sr = Number(body.sample_rate) === 44100 ? 44100 : 48000;
  const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);

  try {
    const db = getServiceClient();
    const month = monthKst();

    /* 같은 달에 같은 곡(track_hash)을 이미 처리했으면 설문 게이트·한도 검사 없이 통과 (재조정 무료) */
    let repeatTrack = false;
    if (trackHash) {
      const { data: tr } = await db
        .from("aimm_runs")
        .select("id")
        .eq("user_id", user.id)
        .eq("month", month)
        .eq("track_hash", trackHash)
        .limit(1)
        .maybeSingle();
      repeatTrack = Boolean(tr);
    }

    if (!repeatTrack) {
      const summary = await getUsageSummary(user.id);
      if (summary.survey.required) {
        return err(
          "survey_required",
          "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
          409,
          undefined,
          { survey_required: true, usage: summary.total, threshold: summary.survey.threshold },
        );
      }
      if (summary.used >= summary.limit) {
        return err(
          "quota_exhausted",
          `이번 달 무료 베타 ${summary.limit}곡을 모두 사용했습니다.`,
          429,
          { n: summary.limit },
          { quota: { used: summary.used, limit: summary.limit } },
        );
      }
    }

    const jobId = crypto.randomUUID();
    const inputKey = buildInputKey(user.id, jobId, filename);
    const resultKey = buildResultKey(user.id, jobId, bit, sr);
    const name = filename.replace(/\.[^.]+$/, "");

    const { error } = await db.from("aimm_jobs").insert({
      id: jobId,
      user_id: user.id,
      filename,
      name,
      file_size_bytes: size,
      input_key: inputKey,
      result_key: resultKey,
      bit_depth: bit,
      sample_rate: sr,
      status: "created",
      track_hash: trackHash,
    });
    if (error) return err("job_insert_failed", error.message, 500);

    const uploadUrl = await presignPut(inputKey, "audio/wav", 900);
    return json({
      ok: true,
      job: {
        id: jobId,
        upload_url: uploadUrl,
        expires_in: 900,
        bit_depth: bit,
        sample_rate: sr,
        filename,
      },
    });
  } catch (e) {
    return err("job_failed", (e as Error).message, 500);
  }
}
