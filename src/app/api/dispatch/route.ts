import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { headObject, headObjectInfo, presignGet, presignPut, readObjectPrefix, deleteObject, copyObjectIfMatch, monthKst } from "@/lib/r2";
import { dispatchToEngine } from "@/lib/engine";
import { buildWorkerRequest } from "@/lib/gpu-params";
import { parseContrib, aimRunProofHash } from "@/lib/contrib";
import { betaActive, monthLimit, SURVEY_AFTER } from "@/lib/beta";
import { disallowedFeatures, requiredPlanFor, gpuRequestedFeatures } from "@/lib/plan-features";
import { parseWavHeader } from "@/lib/wav";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_DURATION_SEC = 600; // 10분 상한 (WAV 헤더로 검사)
const DISPATCH_STALE_MS = 90_000;

interface JobRow {
  id: string;
  user_id: string;
  filename: string;
  name: string;
  file_size_bytes: number;
  input_key: string;
  result_key: string;
  bit_depth: number;
  sample_rate: number;
  status: string;
  dispatch_started_at: string | null;
  dispatched_at: string | null;
  dispatch_attempts: number | null;
  error: string | null;
  track_hash: string | null;
}

interface ChargeResult {
  decision?: string;
  run_id?: string | null;
  charged?: boolean;
  track_hash?: string | null;
  created_at?: string | null;
  used?: number;
  limit?: number;
  total?: number;
  threshold?: number;
}

/** POST /api/dispatch — 업로드 검증 → 회원별 원자적 한도 판정 → Modal GPU /process 전달 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  const user = auth.user;

  const body = await readBody(req);
  const contrib = parseContrib(body);
  const jobId = String(body.job_id ?? "").trim();
  if (!jobId) return err("job_not_found", "작업을 찾을 수 없습니다.", 404);

  const db = getServiceClient();
  const { data: jobData, error: jobErr } = await db
    .from("aimm_jobs")
    .select("*")
    .eq("id", jobId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (jobErr) return err("job_load_failed", jobErr.message, 500);
  const job = jobData as JobRow | null;
  if (!job) return err("job_not_found", "작업을 찾을 수 없습니다.", 404);

  if (job.status === "processing" || job.status === "done") {
    return json({ ok: true, dispatched: true, already: true });
  }
  if (job.status === "failed") {
    return err("engine_error", job.error || "GPU 처리에 실패했습니다.", 502);
  }

  // 이미 Modal 로 보낸 요청이 대기 중이면 중복 전송하지 않는다.
  if (job.status === "dispatching") {
    const resultSize = await headObject(job.result_key);
    if (resultSize !== null) {
      await db.from("aimm_jobs").update({ status: "processing", dispatched_at: job.dispatched_at ?? new Date().toISOString() }).eq("id", jobId);
      return json({ ok: true, dispatched: true, already: true });
    }
    const started = job.dispatch_started_at ? new Date(job.dispatch_started_at).getTime() : 0;
    if (started && Date.now() - started < DISPATCH_STALE_MS) {
      return json({ ok: false, code: "engine_pending", pending: true, error: "GPU 서버 응답 대기 중" }, { status: 202 });
    }
  }

  try {
    const month = monthKst();

    /* ---------- 출시 조건 2: 업로드 크기·헤더를 서버에서 검증 ---------- */
    /* 검사·과금·GPU 전달은 모두 서버 전용 복사본(lockedKey)으로 한다 — 재전송 때는 기존 복사본을 그대로 쓴다 */
    const lockedKey = job.input_key.replace(/\.wav$/i, "") + ".locked.wav";
    let head = await headObjectInfo(lockedKey);
    if (!head) {
      const original = await headObjectInfo(job.input_key);
      if (original && original.size > 0 && original.size <= MAX_INPUT_BYTES && original.etag) {
        await copyObjectIfMatch(job.input_key, lockedKey, original.etag);
        head = await headObjectInfo(lockedKey);
      } else {
        head = original; // 아래 검사에서 거절된다
      }
    }
    if (!head || head.size <= 0) {
      return err("upload_incomplete", "아직 업로드가 끝나지 않았습니다.", 409, undefined, { uploaded: 0 });
    }
    const failUploaded = async (message: string) => {
      await deleteObject(job.input_key);
      await deleteObject(lockedKey);
      await db
        .from("aimm_jobs")
        .update({ status: "failed", error: message })
        .eq("id", jobId)
        .in("status", ["created", "dispatching"]);
    };
    if (head.size > MAX_INPUT_BYTES || head.size !== Number(job.file_size_bytes)) {
      await failUploaded("업로드 파일 크기가 신고한 크기와 다르거나 200MB를 넘습니다.");
      return err("invalid_file_size", "파일 크기가 신고한 크기와 다르거나 200MB를 넘습니다. 다시 업로드해 주세요.", 413, { mb: 200 });
    }
    const prefix = await readObjectPrefix(lockedKey, 4096);
    const wav = parseWavHeader(prefix, head.size);
    if (!wav.riff) {
      await failUploaded("RIFF/WAVE 헤더가 아닙니다.");
      return err("invalid_wav", "WAV 파일만 처리할 수 있습니다.", 422);
    }
    if (wav.durationSec !== null && wav.durationSec > MAX_DURATION_SEC + 0.5) {
      await failUploaded(`곡 길이(${Math.round(wav.durationSec)}초)가 10분을 넘습니다.`);
      return err("duration_too_long", "10분 이하 곡만 GPU 서버에서 처리할 수 있습니다.", 422, { max_sec: MAX_DURATION_SEC });
    }

    /* ---------- ⑫ GPU 경로 플랜 권한 검사 (베타 중에는 전부 허용) ---------- */
    const workerReq = buildWorkerRequest(body.settings ?? null);
    if (!betaActive()) {
      const features = gpuRequestedFeatures({
        bitDepth: job.bit_depth,
        settings: body.settings ?? null,
        features: body.plan_features ?? body.features,
      });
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

    /* ---------- 출시 조건 1: 같은 job_id 는 status 조건부 update 로 1건만 선점한다 ---------- */
    const nowIso = new Date().toISOString();
    const claimUpdate = {
      status: "dispatching",
      dispatch_started_at: nowIso,
      dispatch_attempts: (job.dispatch_attempts ?? 0) + 1,
      input_etag: head.etag,
    };
    const cutoff = new Date(Date.now() - DISPATCH_STALE_MS).toISOString();
    const claimQuery =
      job.status === "created"
        ? db.from("aimm_jobs").update(claimUpdate).eq("id", jobId).eq("status", "created")
        : db.from("aimm_jobs").update(claimUpdate).eq("id", jobId).eq("status", "dispatching").lt("dispatch_started_at", cutoff);
    const { data: claimed, error: claimErr } = await claimQuery.select("id");
    if (claimErr) return err("dispatch_failed", claimErr.message, 500);
    if (!claimed || claimed.length === 0) {
      // 다른 요청이 먼저 선점했거나 방금 재전송됐다 — 중복 전송하지 않는다
      return json({ ok: false, code: "engine_pending", pending: true, error: "GPU 서버 응답 대기 중" }, { status: 202 });
    }

    const revertCreated = async () => {
      await db.from("aimm_jobs").update({ status: "created", dispatch_started_at: null }).eq("id", jobId).eq("status", "dispatching");
    };

    /* ---------- 출시 조건 1·10: 회원별 advisory lock 안에서 한도·무료 재렌더·설문 판정 + 기록, ETag 로 곡 지문 검증 ---------- */
    const { data: chargeData, error: chargeErr } = await db.rpc("aimm_charge_gpu", {
      p_user: user.id,
      p_job_id: jobId,
      p_month: month,
      p_track_hash: job.track_hash ?? null,
      p_input_etag: head.etag ?? null,
      p_limit: monthLimit(),
      p_survey_threshold: SURVEY_AFTER,
      p_admin: isAdminEmail(user.email),
      p_fields: {
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        manual_count: contrib.manual_count,
      },
    });
    if (chargeErr) {
      await revertCreated();
      return err("dispatch_failed", `사용량 기록 실패: ${chargeErr.message}`, 500);
    }
    const charge = (chargeData ?? {}) as ChargeResult;
    const limit = charge.limit ?? monthLimit();

    if (charge.decision === "survey_required") {
      await revertCreated();
      return err(
        "survey_required",
        "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
        409,
        undefined,
        { survey_required: true, usage: charge.total ?? 0, threshold: charge.threshold ?? SURVEY_AFTER },
      );
    }
    if (charge.decision === "quota_exhausted") {
      /* 한도 소진은 이 작업을 실패로 정리한다 — 대기 중 작업(row)이 남아 job 생성 상한을 잡아먹지 않게.
         다음 달·한도 회복 후에는 새 작업으로 다시 실행하면 된다. */
      await db
        .from("aimm_jobs")
        .update({ status: "failed", error: "이번 달 한도를 모두 사용했습니다." })
        .eq("id", jobId)
        .eq("status", "dispatching");
      return err(
        "quota_exhausted",
        `이번 달 무료 베타 ${limit}곡을 모두 사용했습니다.`,
        429,
        { n: limit },
        { quota: { used: charge.used ?? 0, limit } },
      );
    }

    /* 새로 기록된 행의 위변조 방지 지문 — 함수가 확정한 track_hash·created_at 으로 계산한다 */
    if (charge.run_id && charge.created_at && (charge.decision === "charged" || charge.decision === "repeat")) {
      const proof = aimRunProofHash({
        user_id: user.id,
        track_hash: charge.track_hash ?? null,
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        created_at: charge.created_at,
      });
      await db.from("aimm_runs").update({ proof_hash: proof }).eq("id", charge.run_id);
    }

    const inputUrl = await presignGet(lockedKey, 7200);
    const uploadUrl = await presignPut(job.result_key, "audio/wav", 7200);
    const payload = {
      job_id: job.id,
      mode: workerReq.mode,
      inputs: [{ url: inputUrl, kind: "master" }],
      params: workerReq.params,
      output: {
        sample_rate: job.sample_rate,
        bit_depth: job.bit_depth,
        result_key: job.result_key,
        upload_url: uploadUrl,
      },
      callback_url: null,
    };

    const result = await dispatchToEngine(payload, 50_000);
    if (result.pending) {
      return json({ ok: false, code: "engine_pending", pending: true, error: result.error || "GPU 서버 응답 대기 중" }, { status: 202 });
    }
    if (!result.accepted) {
      await db.from("aimm_jobs").update({ status: "failed", error: result.error ?? "GPU 처리 요청 실패" }).eq("id", jobId);
      /* GPU 접수 실패 — 이 작업으로 잡힌 사용량 행을 지워 환급한다 */
      await db.from("aimm_runs").delete().eq("job_id", jobId);
      return err("engine_error", result.error ?? "GPU 처리 요청에 실패했습니다.", 502);
    }

    await db
      .from("aimm_jobs")
      .update({ status: "processing", dispatched_at: new Date().toISOString(), engine: "modal", input_etag: head.etag })
      .eq("id", jobId);

    return json({ ok: true, dispatched: true, charged: charge.decision === "charged", repeat: charge.decision === "repeat" });
  } catch (e) {
    return err("dispatch_failed", (e as Error).message, 500);
  }
}
