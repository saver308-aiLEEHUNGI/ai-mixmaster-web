import { json } from "@/lib/http";
import { BETA, presetForClient } from "@/lib/beta";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return json({ ok: true, beta: BETA, preset: presetForClient() });
}
