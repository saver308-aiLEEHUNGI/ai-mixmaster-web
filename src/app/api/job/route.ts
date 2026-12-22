import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary, getTrackRevisionState } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { buildInputKey, buildResultKey, presignPut, monthKst } from "@/lib/r2";
import { betaActive } from "@/lib/beta";
import { disallowedFeatures, requiredPlanFor, gpuRequestedFeatures, normalizeTrackHash } from "@/lib/plan-features";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 200 * 1024 * 1024;
/** 회원당 최근 1시간 미실행(created·dispatching) GPU 작업 상한 (출시 조건 2) */
const MAX_PENDING_JOBS = 10;
const PENDING_JOB_WINDOW_MIN = 60;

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
  // 브라우저가 보낸 곡 지문 — 최종 신뢰는 dispatch 에서 업로드 파일의 R2 ETag 로 다시 검증한다 (⑩)
  const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);

  try {
    /* ⑫ GPU 경로 플랜 권한 검사 — 베타 중에는 전부 허용 */
    if (!betaActive()) {
      const features = gpuRequestedFeatures({ bitDepth: bit, features: body.plan_features ?? body.features });
      const blocked = disallowedFeatures(features, false, "free");
      if (blocked.length) {
        const need = requiredPlanFor(blocked);
        return err(
          "plan_locked",
          `${need === "pro" ? "Pro" : "Starter"} 플랜에서 쓸 수 있는 기능입니다.`,
          403,
          { plan: need === "pro" ? "Pro" : "Starter", feature: blocked[0] },
          { required: need, features: blocked },
        );
      }
    }

    const db = getServiceClient();
    const month = monthKst();

    /* 같은 달에 같은 곡(track_hash)이 이미 있고 무료 재렌더 상한(10회) 이내면 설문 게이트·한도 검사 없이 통과
       (최초 1회 차감 + 무료 재렌더 10회 = 총 11회까지 무차감 · 12회째부터 새 곡처럼 1곡 차감)
       — 이 사전 검사는 화면 안내용이고, 최종 차감 판정은 dispatch 의 원자적 함수(aimm_charge_gpu)가 한다. */
    const rev = trackHash ? await getTrackRevisionState(user.id, month, trackHash) : null;
    const repeatTrack = Boolean(rev && rev.repeatAllowed);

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

    /* 미실행 작업 상한 + insert 를 회원별 advisory lock 안에서 원자적으로 처리한다 */
    const { data: created, error: insErr } = await db.rpc("aimm_create_job_limited", {
      p_user: user.id,
      p_id: jobId,
      p_filename: filename,
      p_name: name,
      p_size: size,
      p_input_key: inputKey,
      p_result_key: resultKey,
      p_bit_depth: bit,
      p_sample_rate: sr,
      p_track_hash: trackHash,
      p_pending_limit: MAX_PENDING_JOBS,
      p_window_min: PENDING_JOB_WINDOW_MIN,
      p_admin: isAdminEmail(user.email),
    });
    if (insErr) return err("job_insert_failed", insErr.message, 500);
    const decision = (created ?? {}) as { decision?: string; count?: number; limit?: number };
    if (decision.decision === "too_many") {
      return err(
        "too_many_jobs",
        "대기 중인 GPU 작업이 너무 많습니다. 1시간 뒤에 다시 시도해 주세요.",
        429,
        { limit: MAX_PENDING_JOBS },
        { pending: decision.count ?? 0, limit: MAX_PENDING_JOBS, window_minutes: PENDING_JOB_WINDOW_MIN },
      );
    }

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
