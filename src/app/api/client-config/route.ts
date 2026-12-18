import { json } from "@/lib/http";
import { env } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 브라우저 인증( Supabase GoTrue REST )에 필요한 공개 값만 내려준다. anon key 는 공개 키다. */
export async function GET() {
  return json({
    ok: true,
    url: env.supabaseUrl,
    anonKey: env.supabaseAnonKey,
    siteUrl: env.siteUrl,
  });
}
