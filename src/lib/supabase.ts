import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env, isSupabaseConfigured } from "./env";

let serviceClient: SupabaseClient | null = null;
let anonClient: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient {
  if (!isSupabaseConfigured() || !env.supabaseServiceKey) {
    throw new Error("Supabase service role is not configured.");
  }
  if (!serviceClient) {
    serviceClient = createClient(env.supabaseUrl, env.supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { "X-Client-Info": "ai-mixmaster-web-service" } },
    });
  }
  return serviceClient;
}

export function getAnonClient(): SupabaseClient {
  if (!isSupabaseConfigured()) throw new Error("Supabase anon is not configured.");
  if (!anonClient) {
    anonClient = createClient(env.supabaseUrl, env.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return anonClient;
}

export interface AuthedUser {
  id: string;
  email: string;
  created_at: string | null;
  accessToken: string;
}

export function bearerToken(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

/** Authorization: Bearer <access_token> 검증 */
export async function getUserFromRequest(req: Request): Promise<AuthedUser | null> {
  const token = bearerToken(req);
  if (!token) return null;
  if (!isSupabaseConfigured()) return null;
  try {
    const { data, error } = await getAnonClient().auth.getUser(token);
    if (error || !data.user?.email) return null;
    return {
      id: data.user.id,
      email: data.user.email,
      created_at: data.user.created_at ?? null,
      accessToken: token,
    };
  } catch {
    return null;
  }
}
