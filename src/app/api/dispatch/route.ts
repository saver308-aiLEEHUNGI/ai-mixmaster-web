import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { getUsageSummary, getTrackRevisionState } from "@/lib/usage";
import { headObject, presignGet, presignPut, readObjectPrefix, monthKst } from "@/lib/r2";
import { dispatchToEngine } from "@/lib/engine";
import { buildWorkerRequest } from "@/lib/gpu-params";
import { parseContrib, aimRunProofHash } from "@/lib/contrib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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

function ascii(bytes: Uint8Array, offset: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i += 1) s += String.fromCharCode(bytes[offset + i] ?? 0);
  return s;
}

/** POST /api/dispatch — R2 입력 확인 → Modal GPU /process 전달 */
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
    if (started && Date.now() - started < 90_000) {
      return json({ ok: false, code: "engine_pending", pending: true, error: "GPU 서버 응답 대기 중" }, { status: 202 });
    }
  }

  try {
    const month = monthKst();

    // 이 작업이 이미 사용량에 잡혔는지(job_id) 확인한다.
    const { data: existingRun } = await db
      .from("aimm_runs")
      .select("id, proof_hash")
      .eq("job_id", jobId)
      .maybeSingle();

    // 같은 달에 같은 곡(track_hash)이 이미 있고 무료 재렌더 상한(10회) 이내면 charged:false 이력 행을 남기고
    // 추가 차감 없이 통과한다 (최초 1회 차감 + 무료 재렌더 10회 = 총 11회까지 무차감).
    // 무료 재렌더 10회를 넘기면 새 곡처럼 1곡 차감한다.
    let repeatTrack = false;
    if (!existingRun && job.track_hash){
      const rev = await getTrackRevisionState(user.id, month, job.track_hash);
      repeatTrack = rev.repeatAllowed;
    }
    const needsCharge = !existingRun && !repeatTrack;
    const isFreeRevision = !existingRun && repeatTrack;

    if (needsCharge) {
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

    const inputSize = await headObject(job.input_key);
    if (inputSize === null || inputSize <= 0) {
      return err("upload_incomplete", "아직 업로드가 끝나지 않았습니다.", 409, undefined, { uploaded: 0 });
    }
    const prefix = await readObjectPrefix(job.input_key, 12);
    if (!prefix || prefix.byteLength < 12 || ascii(prefix, 0, 4) !== "RIFF" || ascii(prefix, 8, 4) !== "WAVE") {
      await db.from("aimm_jobs").update({ status: "failed", error: "RIFF/WAVE 헤더가 아닙니다." }).eq("id", jobId);
      return err("invalid_wav", "WAV 파일만 처리할 수 있습니다.", 422);
    }

    const inputUrl = await presignGet(job.input_key, 7200);
    const uploadUrl = await presignPut(job.result_key, "audio/wav", 7200);

    // 화면 설정(dispatch 요청 body.settings)을 검증·정규화해 Modal RenderParams 로 옮긴다.
    // settings 가 없거나 비어 있을 때만 buildWorkerRequest 가 PRESET(황금 밸런스)로 폴백한다.
    const workerReq = buildWorkerRequest(body.settings ?? null);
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

    const nowIso = new Date().toISOString();
    await db
      .from("aimm_jobs")
      .update({
        status: "dispatching",
        dispatch_started_at: nowIso,
        dispatch_attempts: (job.dispatch_attempts ?? 0) + 1,
      })
      .eq("id", jobId);

    /* 사운드 디렉팅 기록 + 서버 시각 + SHA-256 위변조 방지 지문 (로컬 렌더 기록과 같은 형식) */
    const runContribFields = () => {
      const hashForRow = job.track_hash ?? null;
      return {
        created_at: nowIso,
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        manual_count: contrib.manual_count,
        proof_hash: aimRunProofHash({
          user_id: user.id,
          track_hash: hashForRow,
          track_title: contrib.track_title,
          contrib_summary: contrib.contrib_summary,
          contrib_detail: contrib.contrib_detail,
          created_at: nowIso,
        }),
      };
    };

    if (needsCharge) {
      await db.from("aimm_runs").upsert(
        { user_id: user.id, job_id: jobId, kind: "gpu", month, track_hash: job.track_hash ?? null, charged: true, ...runContribFields() },
        { onConflict: "job_id", ignoreDuplicates: true },
      );
    } else if (isFreeRevision) {
      await db.from("aimm_runs").upsert(
        { user_id: user.id, job_id: jobId, kind: "gpu", month, track_hash: job.track_hash ?? null, charged: false, ...runContribFields() },
        { onConflict: "job_id", ignoreDuplicates: true },
      );
    } else if (existingRun && !(existingRun as { proof_hash?: string | null }).proof_hash && (contrib.contrib_summary || contrib.contrib_detail)) {
      /* 이미 기록된 행에 사운드 디렉팅 기록이 빠져 있으면(재시도·이전 버전 기록) 채워 넣는다 */
      await db.from("aimm_runs").update(runContribFields()).eq("job_id", jobId).eq("user_id", user.id);
    }

    const result = await dispatchToEngine(payload, 50_000);
    if (result.pending) {
      return json({ ok: false, code: "engine_pending", pending: true, error: result.error || "GPU 서버 응답 대기 중" }, { status: 202 });
    }
    if (!result.accepted) {
      await db.from("aimm_jobs").update({ status: "failed", error: result.error ?? "GPU 처리 요청 실패" }).eq("id", jobId);
      if (needsCharge || isFreeRevision) await db.from("aimm_runs").delete().eq("job_id", jobId);
      return err("engine_error", result.error ?? "GPU 처리 요청에 실패했습니다.", 502);
    }

    await db
      .from("aimm_jobs")
      .update({ status: "processing", dispatched_at: new Date().toISOString(), engine: "modal" })
      .eq("id", jobId);

    return json({ ok: true, dispatched: true, charged: needsCharge, repeat: isFreeRevision });
  } catch (e) {
    return err("dispatch_failed", (e as Error).message, 500);
  }
}
