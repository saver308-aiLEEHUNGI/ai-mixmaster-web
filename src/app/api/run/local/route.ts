import { resolveAuth } from "@/lib/auth";
import { json, err, readBody } from "@/lib/http";
import { getUsageSummary } from "@/lib/usage";
import { getServiceClient } from "@/lib/supabase";
import { monthKst } from "@/lib/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 클라이언트가 보낸 멱등 키(run_id) 정규화 — 허용 문자·길이를 제한해 임의 문자열 저장을 막는다. */
function normalizeRunId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_.:-]{8,80}$/.test(v)) return null;
  return v;
}

/** 곡 지문(track_hash) 정규화 — 파일명+크기+길이+앞뒤 샘플 기반 해시 */
function normalizeTrackHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) return null;
  return v;
}

/**
 * POST /api/run/local — 브라우저(기기 안) 렌더 1회 완료 기록. 월 한도·설문 게이트를 서버가 강제한다.
 *   · run_id 멱등: 이미 기록된 run_id → 차감 없이 { ok:true, idempotent:true }
 *   · 곡 단위 차감(track_hash): 같은 달에 같은 곡을 다시 렌더하면 사용 횟수를 추가 차감하지 않는다
 *       → { ok:true, repeat:true, charged:false } (신규 곡 최초 1회만 1곡 차감)
 */
export async function POST(req: Request) {
  const auth = await resolveAuth(req);
  if (auth.kind !== "user") return err("unauthorized", "로그인이 필요합니다.", 401);

  try {
    const body = await readBody(req);
    const runId = normalizeRunId(body.run_id ?? body.runId ?? body.idempotency_key);
    const trackHash = normalizeTrackHash(body.track_hash ?? body.trackHash);
    const db = getServiceClient();
    const month = monthKst();

    /* 같은 run_id 의 기록이 이미 있으면 한도·게이트 검사보다 먼저 성공으로 돌려준다
       (차감 후 한도가 찬 상태에서 재시도해도 실패로 보이지 않게) */
    const findExisting = async () => {
      if (!runId) return null;
      const { data, error } = await db
        .from("aimm_runs")
        .select("id")
        .eq("user_id", auth.user.id)
        .eq("run_id", runId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data ?? null;
    };
    const usageResponse = async (extra: Record<string, unknown>) => {
      const s0 = await getUsageSummary(auth.user.id);
      return json({
        ok: true,
        ...extra,
        usage: { used: s0.used, limit: s0.limit, total: s0.total, month },
      });
    };
    const idempotentResponse = async () => await usageResponse({ idempotent: true });
    if (await findExisting()) return await idempotentResponse();

    /* 같은 달에 같은 곡(track_hash)을 이미 처리했으면 추가 차감 없이 통과 */
    if (trackHash) {
      const { data: sameTrack, error: eTr } = await db
        .from("aimm_runs")
        .select("id")
        .eq("user_id", auth.user.id)
        .eq("month", month)
        .eq("track_hash", trackHash)
        .limit(1)
        .maybeSingle();
      if (eTr) throw new Error(eTr.message);
      if (sameTrack) return await usageResponse({ repeat: true, charged: false });
    }

    const s = await getUsageSummary(auth.user.id);
    if (s.survey.required) {
      /* 동시 재시도의 첫 요청이 방금 기록돼 게이트가 켜진 경우 — 같은 run_id 면 차감 없이 성공으로 돌려준다 */
      if (await findExisting()) return await idempotentResponse();
      return err(
        "survey_required",
        "짧은 의견을 먼저 들려주세요. 응답을 제출하면 바로 이어서 진행됩니다.",
        409,
        undefined,
        { survey_required: true, usage: s.total, threshold: s.survey.threshold },
      );
    }
    if (s.used >= s.limit) {
      if (await findExisting()) return await idempotentResponse();
      /* 동시 요청으로 같은 곡이 방금 기록된 경우도 차감 없이 통과 */
      if (trackHash) {
        const { data: sameTrack2 } = await db
          .from("aimm_runs")
          .select("id")
          .eq("user_id", auth.user.id)
          .eq("month", month)
          .eq("track_hash", trackHash)
          .limit(1)
          .maybeSingle();
        if (sameTrack2) return await usageResponse({ repeat: true, charged: false });
      }
      return err(
        "quota_exhausted",
        `이번 달 한도(${s.limit}곡)를 모두 사용했습니다.`,
        429,
        { n: s.limit },
        { quota: { used: s.used, limit: s.limit } },
      );
    }
    const { error } = await db.from("aimm_runs").insert({
      user_id: auth.user.id,
      kind: "local",
      month,
      run_id: runId,
      track_hash: trackHash,
    });
    if (error) {
      /* 동시 재시도가 같은 run_id 로 둘 다 insert 를 시도하면 하나만 성공한다 — 진 쪽은 이미 기록됨으로 본다 */
      if (runId && (error as { code?: string }).code === "23505") {
        return json({ ok: true, idempotent: true });
      }
      return err("run_failed", error.message, 500);
    }
    return await usageResponse({ charged: true, repeat: false });
  } catch (e) {
    return err("run_failed", (e as Error).message, 500);
  }
}
