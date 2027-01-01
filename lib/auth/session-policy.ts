import { z } from "zod";

/**
 * Pure session rules shared by the session Route Handler and tests.
 * No Firebase imports here, so this stays unit-testable.
 */

/**
 * Firebase Hosting / App Hosting forward only the cookie named `__session`
 * to the backend, so the session uses that name.
 */
export const SESSION_COOKIE_NAME = "__session";

/** A session cookie may only be minted from an ID token issued this recently. */
export const MAX_SIGN_IN_AGE_SECONDS = 5 * 60;

export const createSessionRequestSchema = z.object({
  idToken: z.string().min(20).max(8192),
});
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

export function isRecentSignIn(authTimeSeconds: number, nowMs: number = Date.now()): boolean {
  const ageSeconds = nowMs / 1000 - authTimeSeconds;
  return ageSeconds >= -60 && ageSeconds <= MAX_SIGN_IN_AGE_SECONDS;
}

/**
 * CSRF defence for cookie-setting endpoints: the browser-supplied Origin must
 * match the host that served the request. Requests without Origin are rejected.
 */
export function isSameOrigin(originHeader: string | null, requestUrl: string): boolean {
  if (!originHeader) return false;
  try {
    return new URL(originHeader).origin === new URL(requestUrl).origin;
  } catch {
    return false;
  }
}

export interface SessionCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: "/";
  maxAge: number;
}

export function sessionCookieOptions(maxAgeSeconds: number, secure: boolean): SessionCookieOptions {
  return { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: maxAgeSeconds };
}
