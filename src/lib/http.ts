import { NextResponse } from "next/server";

export function json<T>(data: T, init?: ResponseInit): NextResponse {
  return NextResponse.json(data, init);
}

/**
 * AI MIX MASTERING API 오류 형식 — 프런트(tt('gpu.err.'+code))가 자기 언어 문구를 고른다.
 * { ok:false, error, code, params?, ...extra }
 */
export function err(
  code: string,
  message: string,
  status = 400,
  params?: Record<string, unknown>,
  extra?: Record<string, unknown>,
): NextResponse {
  const body: Record<string, unknown> = { ok: false, error: message, code };
  if (params) body.params = params;
  if (extra) Object.assign(body, extra);
  return NextResponse.json(body, { status });
}

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await req.json();
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
