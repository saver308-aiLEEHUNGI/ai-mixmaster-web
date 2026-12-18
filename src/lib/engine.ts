import { env } from "./env";

export interface EngineHealth {
  ok: boolean;
  http: number;
  body: Record<string, unknown> | null;
  error?: string;
}

export async function engineHealth(timeoutMs = 12_000): Promise<EngineHealth> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.audioEngineApiKey) headers.authorization = `Bearer ${env.audioEngineApiKey}`;
  try {
    const res = await fetch(`${env.audioEngineUrl}/health`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    let body: Record<string, unknown> | null = null;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    return { ok: res.ok, http: res.status, body };
  } catch (e) {
    return { ok: false, http: 0, body: null, error: (e as Error).name || "fetch_failed" };
  }
}

export interface DispatchEngineResult {
  accepted: boolean;
  pending: boolean;
  status: number;
  error: string | null;
}

/** Modal GPU /process 호출 — 동기 202 접수(콜백 없이 R2 결과 파일 폴링) */
export async function dispatchToEngine(payload: unknown, timeoutMs = 50_000): Promise<DispatchEngineResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.audioEngineApiKey) headers.authorization = `Bearer ${env.audioEngineApiKey}`;
  try {
    const res = await fetch(`${env.audioEngineUrl}/process`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    const text = await res.text();
    if (res.status >= 200 && res.status < 300) {
      return { accepted: true, pending: false, status: res.status, error: null };
    }
    return { accepted: false, pending: false, status: res.status, error: `GPU 서버 오류 ${res.status}: ${text.slice(0, 200)}` };
  } catch (e) {
    const name = (e as Error)?.name || "Error";
    if (name === "TimeoutError" || name === "AbortError") {
      return { accepted: false, pending: true, status: 0, error: "GPU 서버 응답 대기 중" };
    }
    return { accepted: false, pending: true, status: 0, error: `GPU 서버 연결 대기: ${name}` };
  }
}

export interface AnalyzeResult {
  ok: boolean;
  data: Record<string, unknown> | null;
  error: string | null;
}

export async function analyzeResult(songId: string, url: string, timeoutMs = 25_000): Promise<AnalyzeResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.audioEngineApiKey) headers.authorization = `Bearer ${env.audioEngineApiKey}`;
  try {
    const res = await fetch(`${env.audioEngineUrl}/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ song_id: songId, url }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) return { ok: false, data: null, error: `analyze ${res.status}` };
    const data = (await res.json()) as Record<string, unknown>;
    return { ok: true, data, error: null };
  } catch (e) {
    return { ok: false, data: null, error: (e as Error).message };
  }
}
