import "server-only";
import { cookies } from "next/headers";
import { cache } from "react";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-policy";
import { verifySessionCookie, type SessionUser } from "@/lib/firebase/server/session";

/**
 * The signed-in user for the current request, verified against Firebase
 * (including revocation). Deduplicated per request via React `cache`.
 */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  const cookie = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return verifySessionCookie(cookie);
});
