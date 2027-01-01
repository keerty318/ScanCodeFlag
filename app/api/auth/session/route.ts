import { NextResponse, type NextRequest } from "next/server";
import { RATE_LIMITS, consumeSafely } from "@/domain/security/rate-limit";
import { requestContextFromHeaders } from "@/domain/security/request-context";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { recordAuthEvent } from "@/lib/auth/auth-audit";
import { ensureUserProfile } from "@/lib/auth/user-profile-sync";
import {
  SESSION_COOKIE_NAME,
  createSessionRequestSchema,
  isSameOrigin,
  sessionCookieOptions,
} from "@/lib/auth/session-policy";
import { getServerEnv } from "@/lib/env/server";
import { APP_CHECK_HEADER, verifyAppCheckToken } from "@/lib/firebase/server/app-check";
import {
  createSessionCookie,
  revokeSession,
  verifySessionCookie,
} from "@/lib/firebase/server/session";
import { getRateLimiter } from "@/lib/server/rate-limiter";

/**
 * Session endpoint.
 *   POST   { idToken } → verifies a fresh Firebase ID token and sets an httpOnly session cookie.
 *   GET    → returns the current session user, or 401.
 *   DELETE → revokes refresh tokens and clears the cookie.
 *
 * Mutating methods require a same-origin request (CSRF) and the cookie is
 * SameSite=Lax + httpOnly, so it is never readable from JavaScript. Sign-in
 * is rate limited per client IP, can require a valid App Check token
 * (APP_CHECK_ENFORCE), and sign-ins/sign-outs are audited.
 */

const noStore = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 16 * 1024;

function error(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
) {
  return NextResponse.json(
    { error: { code, message } },
    { status, headers: { ...noStore, ...headers } },
  );
}

function isSecure(request: NextRequest): boolean {
  return request.nextUrl.protocol === "https:";
}

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request.headers.get("origin"), request.url)) {
    return error(403, "permission-denied", "Cross-origin request rejected");
  }
  const context = requestContextFromHeaders(request.headers);

  const decision = await consumeSafely(
    getRateLimiter(),
    RATE_LIMITS.login,
    context.ipAddress ?? "unknown-ip",
    (e) =>
      jsonConsoleLogger.log({
        severity: "ERROR",
        message: "Rate limiter unavailable",
        error: e instanceof Error ? e.name : "unknown",
      }),
  );
  if (!decision.allowed) {
    jsonConsoleLogger.log({
      severity: "WARNING",
      message: "Sign-in rate limit exceeded",
      ipAddress: context.ipAddress,
    });
    const retryAfter = String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
    return error(429, "rate-limited", "Too many sign-in attempts. Try again shortly.", {
      "Retry-After": retryAfter,
    });
  }

  const appCheckToken = request.headers.get(APP_CHECK_HEADER);
  if (getServerEnv().APP_CHECK_ENFORCE && !(await verifyAppCheckToken(appCheckToken))) {
    jsonConsoleLogger.log({
      severity: "WARNING",
      message: "Sign-in rejected: App Check failed",
      ipAddress: context.ipAddress,
    });
    return error(
      401,
      "unauthenticated",
      "This app couldn't be verified. Reload the page and try again.",
    );
  }

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return error(413, "invalid-argument", "Request body is too large");
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error(400, "invalid-argument", "Request body must be JSON");
  }
  const parsed = createSessionRequestSchema.safeParse(body);
  if (!parsed.success) return error(400, "invalid-argument", "idToken is required");

  let result: Awaited<ReturnType<typeof createSessionCookie>>;
  try {
    result = await createSessionCookie(parsed.data.idToken);
  } catch (e) {
    // Server misconfiguration (Admin credentials, project id): details go to the logs only.
    jsonConsoleLogger.log({
      severity: "ERROR",
      message: "Session creation failed",
      error: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 600) : "unknown",
    });
    return error(503, "unavailable", "Sign-in is temporarily unavailable. Please try again later.");
  }
  if (!result.ok) {
    jsonConsoleLogger.log({
      severity: "WARNING",
      message: "Sign-in failed",
      code: result.error.code,
      ipAddress: context.ipAddress,
    });
    return error(401, result.error.code, result.error.message);
  }

  await ensureUserProfile(result.value.user);
  await recordAuthEvent(
    "auth.login",
    { uid: result.value.user.uid, email: result.value.user.email },
    context,
    {
      appCheck: appCheckToken ? "present" : "absent",
    },
  );

  const response = NextResponse.json({ user: result.value.user }, { headers: noStore });
  response.cookies.set(
    SESSION_COOKIE_NAME,
    result.value.cookie,
    sessionCookieOptions(result.value.maxAge, isSecure(request)),
  );
  return response;
}

export async function GET(request: NextRequest) {
  const user = await verifySessionCookie(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (!user) return error(401, "unauthenticated", "No active session");
  return NextResponse.json({ user }, { headers: noStore });
}

export async function DELETE(request: NextRequest) {
  if (!isSameOrigin(request.headers.get("origin"), request.url)) {
    return error(403, "permission-denied", "Cross-origin request rejected");
  }
  const cookie = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const user = await verifySessionCookie(cookie);
  await revokeSession(cookie);
  if (user)
    await recordAuthEvent(
      "auth.logout",
      { uid: user.uid, email: user.email },
      requestContextFromHeaders(request.headers),
    );
  const response = new NextResponse(null, { status: 204, headers: noStore });
  response.cookies.set(SESSION_COOKIE_NAME, "", sessionCookieOptions(0, isSecure(request)));
  return response;
}
