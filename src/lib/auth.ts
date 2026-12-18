import { bearerToken, getUserFromRequest, type AuthedUser } from "./supabase";
import { env } from "./env";

export type AuthResult =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "user"; user: AuthedUser };

/** Authorization 헤더 유무까지 구분한다: 헤더가 없으면 none, 있는데 틀리면 invalid */
export async function resolveAuth(req: Request): Promise<AuthResult> {
  const token = bearerToken(req);
  if (!token) return { kind: "none" };
  const user = await getUserFromRequest(req).catch(() => null);
  if (!user) return { kind: "invalid" };
  return { kind: "user", user };
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  if (e === "saver308@gmail.com") return true;
  return env.adminEmails.includes(e);
}
