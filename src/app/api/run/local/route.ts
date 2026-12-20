import { resolveAuth, isAdminEmail } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary, getTrackRevisionState, FREE_RERENDERS_PER_TRACK } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";
import { parseContrib, aimRunProofHash } from "@/lib/contrib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 클라이언트가 보낸 멱등 키(run_id) 정규화 — 허용 문자·길이를 제한해 임의 문자열 저장을 막는다. */
function normalizeRunId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_.:-]{8,80}$/.test(v)) return null;
  return v;
}

/** 곡 지문(track_hash) 정규화 — 순수 오디오(길이·샘플레이트·채널·앞/중간/뒤 구간 체크섬) 기반 해시 */
function normalizeTrackHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) return null;
  return v;
}

/**
 * POST /api/run/local — 브라우저(기기 안) 렌더 1회 완료 기록. 월 한도·설문 게이트를 서버가 강제한다.
 *   · run_id 멱등: 이미 기록된 run_id → 차감 없이 { ok:true, idempotent:true }
 *   · 곡 단위 차감(track_hash): 같은 달에 같은 곡을 다시 렌더하면 무료 재렌더 행(charged:false)을 남기고
 *       곡당 월 10회까지 추가 차감 없이 허용 → { ok:true, repeat:true, charged:false }
 *       최초 1회 차감(charged:true) + 무료 재렌더 10회(charged:false) = 총 11회까지 무차감.
 *       무료 재렌더 10회를 넘기면 새 곡처럼 1곡을 차감한다(charged:true 행 추가).
 *   · bypass:true (‘원본 유지’ 저장): 월 곡 수 한도(used)를 차감하지 않도록 charged:false로 기록만 한다.
 *       이 행은 무료 재렌더 10회 집계에 섞이지 않도록 track_hash 없이 남긴다.
 *   · 사운드 디렉팅(인간 기여) 기록: track_title·contrib_summary·contrib_detail·manual_count 를
 *       같은 행에 저장하고, 서버 시각(created_at)과 함께 SHA-256 proof_hash 를 생성해 저장한다.
 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const body = await readBody(req);
    const runId = normalizeRunId(body.run_id ?? body.runId ?? body.idempotency_key);
    const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);
    const bypass = body.bypass === true || body.bypass === "true" || body.bypass === 1;
    const contrib = parseContrib(body);
    const db = getServiceClient();
    const month = monthKst();

    /* 새 aimm_runs 행에 함께 저장할 사운드 디렉팅 기록 + 서버 시각 + SHA-256 위변조 방지 지문.
       지문 입력: user_id + track_hash + track_title + contrib_summary + contrib_detail + created_at */
    const makeRunFields = (hashForRow: string | null) => {
      const createdAt = new Date().toISOString();
      const proof = aimRunProofHash({
        user_id: auth.user.id,
        track_hash: hashForRow,
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        created_at: createdAt,
      });
      return {
        created_at: createdAt,
        track_title: contrib.track_title,
        contrib_summary: contrib.contrib_summary,
        contrib_detail: contrib.contrib_detail,
        manual_count: contrib.manual_count,
        proof_hash: proof,
      };
    };

    /* 같은 run_id 의 기록이 이미 있으면 한도·게이트 검사보다 먼저 성공으로 돌려준다
       (차감 후 한도가 찬 상태에서 재시도해도 실패로 보이지 않게) */
    const findExisting = async () => {
      if (!runId) return null;
      const { data, error } = await db
        .from("aimm_runs")
        .select("id, proof_hash")
        .eq("user_id", auth.user.id)
        .eq("run_id", runId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return (data as { id: string; proof_hash?: string | null } | null) ?? null;
    };
    const usageResponse = async (extra: Record<string, unknown>) => {
      const s0 = await getUsageSummary(auth.user.id);
      return json({
        ok: true,
        ...extra,
        free_rerender_limit: FREE_RERENDERS_PER_TRACK,
        usage: { used: s0.used, limit: s0.limit, total: s0.total, month },
      });
    };
    const idempotentResponse = async (proof?: string | null) =>
      await usageResponse({ idempotent: true, ...(proof ? { proof_hash: proof } : {}) });
    const existing0 = await findExisting();
    if (existing0) return await idempotentResponse(existing0.proof_hash);

    /* ‘원본 유지’(bypass) 저장: 곡 수 한도를 차감하지 않는 기록만 남긴다.
       track_hash 를 비워 두어 무료 재렌더 10회(charged:false) 집계와도 섞이지 않게 한다. */
    if (bypass) {
      const fields = makeRunFields(null);
      const { error } = await db.from("aimm_runs").insert({
        user_id: auth.user.id,
        kind: "local",
        month,
        run_id: runId,
        track_hash: null,
        charged: false,
        ...fields,
      });
      if (error) {
        if (runId && (error as { code?: string }).code === "23505") {
          const ex = await findExisting();
          return await idempotentResponse(ex?.proof_hash);
        }
        return err("run_failed", error.message, 500);
      }
      return await usageResponse({ repeat: false, charged: false, bypass: true, proof_hash: fields.proof_hash });
    }

    /* 같은 달에 같은 곡(track_hash)이 이미 있고 무료 재렌더 상한(10회) 이내면
       charged:false 이력 행을 남기고 추가 차감 없이 통과한다 */
    const rev = trackHash ? await getTrackRevisionState(auth.user.id, month, trackHash) : null;
    const recordRevision = async (state: Awaited<ReturnType<typeof getTrackRevisionState>>) => {
      const fields = makeRunFields(trackHash);
      const { error } = await db.from("aimm_runs").insert({
        user_id: auth.user.id,
        kind: "local",
        month,
        run_id: runId,
        track_hash: trackHash,
        charged: false,
        ...fields,
      });
      if (error) {
        /* 동시 재시도가 같은 run_id 로 둘 다 insert 를 시도하면 하나만 성공한다 — 진 쪽은 이미 기록됨으로 본다 */
        if (runId && (error as { code?: string }).code === "23505") {
          const ex = await findExisting();
          return await idempotentResponse(ex?.proof_hash);
        }
        return err("run_failed", error.message, 500);
      }
      return await usageResponse({
        repeat: true,
        charged: false,
        free_left: Math.max(0, state.freeLeft - 1),
        proof_hash: fields.proof_hash,
      });
    };
    if (rev && rev.repeatAllowed) return await recordRevision(rev);

    const s = await getUsageSummary(auth.user.id);
    if (s.survey.required) {
      /* 동시 재시도의 첫 요청이 방금 기록돼 게이트가 켜진 경우 — 같은 run_id 면 차감 없이 성공으로 돌려준다 */
      const ex = await findExisting();
      if (ex) return await idempotentResponse(ex.proof_hash);
      return err(
        "survey_required",
        "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
        409,
        undefined,
        { survey_required: true, usage: s.total, threshold: s.survey.threshold },
      );
    }
    /* 관리자(ADMIN_EMAILS)는 월 한도 예외 — /api/run/local/authorize 와 같은 기준 */
    if (!isAdminEmail(auth.user.email) && s.used >= s.limit) {
      const ex = await findExisting();
      if (ex) return await idempotentResponse(ex.proof_hash);
      /* 동시 요청으로 같은 곡이 방금 기록돼 무료 재렌더 상한 이내가 된 경우도 차감 없이 통과 */
      if (trackHash) {
        const rev2 = await getTrackRevisionState(auth.user.id, month, trackHash);
        if (rev2.repeatAllowed) return await recordRevision(rev2);
      }
      return err(
        "quota_exhausted",
        `이번 달 한도(${s.limit}곡)를 모두 사용했습니다.`,
        429,
        { n: s.limit },
        { quota: { used: s.used, limit: s.limit } },
      );
    }
    const fields = makeRunFields(trackHash);
    const { error } = await db.from("aimm_runs").insert({
      user_id: auth.user.id,
      kind: "local",
      month,
      run_id: runId,
      track_hash: trackHash,
      charged: true,
      ...fields,
    });
    if (error) {
      /* 동시 재시도가 같은 run_id 로 둘 다 insert 를 시도하면 하나만 성공한다 — 진 쪽은 이미 기록됨으로 본다 */
      if (runId && (error as { code?: string }).code === "23505") {
        const ex = await findExisting();
        return await idempotentResponse(ex?.proof_hash);
      }
      return err("run_failed", error.message, 500);
    }
    return await usageResponse({
      charged: true,
      repeat: false,
      /* 같은 곡의 무료 재렌더 10회를 넘겨 새 곡처럼 차감된 경우 표시 */
      rerender_limit_exceeded: Boolean(rev && rev.hasTrack && !rev.repeatAllowed),
      proof_hash: fields.proof_hash,
    });
  } catch (e) {
    return err("run_failed", (e as Error).message, 500);
  }
}
