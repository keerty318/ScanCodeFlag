import "server-only";
import type { DecodedIdToken } from "firebase-admin/auth";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { isRecentSignIn } from "@/lib/auth/session-policy";
import { getServerEnv } from "@/lib/env/server";
import { getAdminAuth } from "@/lib/firebase/server/admin";
import type { Result } from "@/types/common";

export interface SessionUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  photoURL: string | null;
  signInProvider: string | null;
}

export function toSessionUser(token: DecodedIdToken): SessionUser {
  return {
    uid: token.uid,
    email: token.email ?? null,
    emailVerified: token.email_verified ?? false,
    displayName: typeof token.name === "string" ? token.name : null,
    photoURL: token.picture ?? null,
    signInProvider: token.firebase.sign_in_provider ?? null,
  };
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/**
 * Admin SDK errors caused by server configuration (no credentials, wrong
 * service account, missing IAM permission), as opposed to a bad user token.
 */
export function isAdminConfigurationError(code: string): boolean {
  return (
    code.startsWith("app/") ||
    code === "auth/insufficient-permission" ||
    code === "auth/project-not-found" ||
    code === "auth/internal-error"
  );
}

export class AdminConfigurationError extends Error {
  constructor(readonly code: string) {
    super(
      `Firebase Admin is not configured correctly (${code}). Set FIREBASE_SERVICE_ACCOUNT_KEY in .env.local ` +
        "(Firebase console → Project settings → Service accounts → Generate new private key), or run " +
        "`gcloud auth application-default login`. See docs/firebase-setup.md.",
    );
    this.name = "AdminConfigurationError";
  }
}

/** Exchanges a fresh ID token for a long-lived, httpOnly session cookie value. */
export async function createSessionCookie(
  idToken: string,
): Promise<Result<{ cookie: string; maxAge: number; user: SessionUser }>> {
  const auth = getAdminAuth();
  let decoded: DecodedIdToken;
  try {
    decoded = await auth.verifyIdToken(idToken, true);
  } catch (error) {
    const code = errorCode(error);
    // Missing/invalid Admin credentials are a server problem, not a bad token:
    // surface them as such (the route answers 503 and logs how to fix it).
    if (isAdminConfigurationError(code)) throw new AdminConfigurationError(code);
    // A project mismatch between client and server config also lands here; log the code to diagnose it.
    jsonConsoleLogger.log({ severity: "WARNING", message: "ID token verification failed", code });
    return {
      ok: false,
      error: { code: "unauthenticated", message: "Invalid or expired ID token" },
    };
  }
  if (!isRecentSignIn(decoded.auth_time)) {
    return {
      ok: false,
      error: { code: "unauthenticated", message: "Sign in again to start a session" },
    };
  }
  const maxAge = getServerEnv().SESSION_COOKIE_MAX_AGE;
  const cookie = await auth.createSessionCookie(idToken, { expiresIn: maxAge * 1000 });
  return { ok: true, value: { cookie, maxAge, user: toSessionUser(decoded) } };
}

/** Verifies a session cookie, including revocation. Returns null when invalid. */
export async function verifySessionCookie(cookie: string | undefined): Promise<SessionUser | null> {
  if (!cookie) return null;
  try {
    return toSessionUser(await getAdminAuth().verifySessionCookie(cookie, true));
  } catch {
    return null;
  }
}

/** Revokes all refresh tokens for the cookie's user (signs out every device). */
export async function revokeSession(cookie: string | undefined): Promise<void> {
  const user = await verifySessionCookie(cookie);
  if (user) await getAdminAuth().revokeRefreshTokens(user.uid);
}
