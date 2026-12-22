import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getServiceClient } from "@/lib/supabase";
import { headObject, presignGet } from "@/lib/r2";
import { analyzeResult } from "@/lib/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 결과 파일 없이 이 시간(15분)이 지나면 실패 처리하고 사용한 곡을 환급한다 (출시 조건 4) */
const JOB_TIMEOUT_MS = 15 * 60 * 1000;

interface JobRow {
  id: string;
  user_id: string;
  filename: string;
  name: string | null;
  file_size_bytes: number;
  result_key: string;
  bit_depth: number;
  sample_rate: number;
  status: string;
  dispatched_at: string | null;
  dispatch_started_at: string | null;
  finished_at: string | null;
  analysis: Record<string, unknown> | null;
  analyze_tries: number | null;
  error: string | null;
}

async function jobIdFrom(req: Request): Promise<string> {
  const url = new URL(req.url);
  const q = url.searchParams.get("job_id");
  if (q) return q.trim();
  const body = await readBody(req);
  return String(body.job_id ?? "").trim();
}

/** GET|POST /api/status — R2 결과 파일 확인 → /analyze 리포트 → 다운로드 URL */
export async function GET(req: Request) {
  return handle(req);
}
export async function POST(req: Request) {
  return handle(req);
}

async function handle(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);
  const jobId = await jobIdFrom(req);
  if (!jobId) return err("job_not_found", "작업을 찾을 수 없습니다.", 404);

  const db = getServiceClient();
  const { data, error } = await db
    .from("aimm_jobs")
    .select("*")
    .eq("id", jobId)
    .eq("user_id", auth.user.id)
    .maybeSingle();
  if (error) return err("status_failed", error.message, 500);
  const job = data as JobRow | null;
  if (!job) return err("job_not_found", "작업을 찾을 수 없습니다.", 404);

  const name = job.name || job.filename.replace(/\.[^.]+$/, "");
  const base = {
    ok: true as const,
    job_id: job.id,
    name,
    bytes: job.file_size_bytes,
    bit_depth: job.bit_depth,
    sample_rate: job.sample_rate,
  };

  if (job.status === "created") {
    return json({ ...base, stage: "uploading", pct: 0 });
  }
  if (job.status === "failed") {
    return err("engine_error", job.error || "GPU 처리에 실패했습니다.", 502);
  }

  const resultSize = await headObject(job.result_key);
  if (resultSize === null && job.status === "done") {
    /* 완료된 작업의 파일이 1일 수명주기로 지워진 경우 — 시간 초과·환급이 아니다 */
    return err("result_expired", "보관 기간(1일)이 지나 결과 파일이 삭제되었습니다.", 410);
  }
  if (resultSize === null) {
    if (!job.dispatched_at && job.status !== "dispatching") {
      return json({ ...base, stage: "ready" });
    }
    const ref = job.dispatched_at || job.dispatch_started_at;
    const elapsed = ref ? Math.max(0, Math.round((Date.now() - new Date(ref).getTime()) / 1000)) : null;
    /* 출시 조건 4: GPU 결과가 없이 15분이 지나면 job failed + 이 job_id 의 aimm_runs 행 삭제(환급) */
    if (ref && elapsed !== null && elapsed * 1000 > JOB_TIMEOUT_MS) {
      const message = "GPU 처리 시간이 초과되어(15분) 작업이 실패 처리되었고 사용한 곡은 환급되었습니다.";
      const { data: failedRows, error: failErr } = await db
        .from("aimm_jobs")
        .update({ status: "failed", error: message, finished_at: new Date().toISOString() })
        .eq("id", job.id)
        .in("status", ["dispatching", "processing"])
        .select("id");
      if (failErr) return err("status_failed", failErr.message, 500);
      if (failedRows && failedRows.length > 0) {
        await db.from("aimm_runs").delete().eq("job_id", job.id).eq("user_id", auth.user.id).eq("kind", "gpu");
      }
      return err("engine_error", message, 504, undefined, {
        job_id: job.id,
        refunded: true,
        timeout_sec: Math.round(JOB_TIMEOUT_MS / 1000),
      });
    }
    return json({ ...base, stage: "processing", elapsed_sec: elapsed });
  }

  let analysis = (job.analysis ?? null) as Record<string, unknown> | null;
  if (job.status !== "done" || !analysis) {
    const tries = (job.analyze_tries ?? 0) + 1;
    if (tries <= 3) {
      try {
        const url = await presignGet(job.result_key, 3600);
        const an = await analyzeResult(job.id, url, 25_000);
        if (an.ok && an.data) {
          analysis = an.data;
          await db
            .from("aimm_jobs")
            .update({ status: "done", finished_at: new Date().toISOString(), analysis, analyze_tries: tries })
            .eq("id", job.id);
        } else {
          await db.from("aimm_jobs").update({ analyze_tries: tries }).eq("id", job.id);
          return json({ ...base, stage: "analyzing", result_bytes: resultSize });
        }
      } catch {
        await db.from("aimm_jobs").update({ analyze_tries: tries }).eq("id", job.id);
        return json({ ...base, stage: "analyzing", result_bytes: resultSize });
      }
    } else {
      analysis = {};
      await db
        .from("aimm_jobs")
        .update({ status: "done", finished_at: new Date().toISOString(), analysis, analyze_tries: tries })
        .eq("id", job.id);
    }
  }

  const detail = ((analysis as Record<string, unknown>)?.detail ?? {}) as Record<string, unknown>;
  const metrics = (detail.metrics ?? {}) as Record<string, unknown>;
  const notes = Array.isArray(detail.notes) ? (detail.notes as unknown[]).slice(0, 4) : [];
  const filename = `${name}_AI-MIX-MASTERING_${job.bit_depth}bit.wav`;
  /* ⑧ 미리듣기(inline) 링크와 지정 파일명으로 저장(attachment)되는 다운로드 링크를 나눈다 */
  const previewUrl = await presignGet(job.result_key, 21600);
  const downloadUrl = await presignGet(job.result_key, 21600, filename);

  return json({
    ...base,
    stage: "done",
    result_bytes: resultSize,
    score: (analysis as Record<string, unknown>)?.score ?? null,
    label: (analysis as Record<string, unknown>)?.label ?? null,
    metrics: {
      lufs: metrics.lufs ?? null,
      true_peak_dbtp: metrics.true_peak_dbtp ?? null,
      crest_db: metrics.crest_db ?? null,
      low_share: metrics.low_share ?? null,
      mid_share: metrics.mid_share ?? null,
      high_share: metrics.high_share ?? null,
      sample_rate: metrics.sample_rate ?? job.sample_rate,
      duration_sec: metrics.duration_sec ?? null,
    },
    notes,
    download_url: downloadUrl,
    preview_url: previewUrl,
    filename,
  });
}
