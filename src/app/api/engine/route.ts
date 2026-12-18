import { json } from "@/lib/http";
import { engineHealth } from "@/lib/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** GET /api/engine — Modal GPU /health 프록시 */
export async function GET() {
  const h = await engineHealth(12_000);
  return json({
    ok: h.ok,
    http: h.http,
    body: h.body,
    error: h.error ?? null,
    ms: 0,
  });
}
