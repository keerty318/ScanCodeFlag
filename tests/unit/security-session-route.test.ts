// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRateLimiter, RATE_LIMITS } from "@/domain/security/rate-limit";

const mocks = vi.hoisted(() => ({
  env: { APP_CHECK_ENFORCE: false },
  limiter: null as unknown as MemoryRateLimiter,
  createSessionCookie: vi.fn(),
  verifySessionCookie: vi.fn(),
  revokeSession: vi.fn(),
  verifyAppCheckToken: vi.fn(),
  recordAuthEvent: vi.fn(),
  ensureUserProfile: vi.fn(),
}));

vi.mock("@/lib/env/server", () => ({ getServerEnv: () => mocks.env }));
vi.mock("@/lib/server/rate-limiter", () => ({ getRateLimiter: () => mocks.limiter }));
vi.mock("@/lib/firebase/server/session", () => ({
  createSessionCookie: mocks.createSessionCookie,
  verifySessionCookie: mocks.verifySessionCookie,
  revokeSession: mocks.revokeSession,
}));
vi.mock("@/lib/firebase/server/app-check", () => ({
  APP_CHECK_HEADER: "x-firebase-appcheck",
  verifyAppCheckToken: mocks.verifyAppCheckToken,
}));
vi.mock("@/lib/auth/auth-audit", () => ({ recordAuthEvent: mocks.recordAuthEvent }));
vi.mock("@/lib/auth/user-profile-sync", () => ({ ensureUserProfile: mocks.ensureUserProfile }));

const { POST, DELETE } = await import("@/app/api/auth/session/route");

const ORIGIN = "https://flags.example.com";
const user = {
  uid: "u1",
  email: "u1@acme.dev",
  emailVerified: true,
  displayName: "U1",
  photoURL: null,
};

function post(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}/api/auth/session`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.7",
      "user-agent": "TestAgent",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.env.APP_CHECK_ENFORCE = false;
  mocks.limiter = new MemoryRateLimiter(() => new Date("2026-10-05T12:00:00Z"));
  mocks.createSessionCookie
    .mockReset()
    .mockResolvedValue({ ok: true, value: { cookie: "session-cookie", maxAge: 3600, user } });
  mocks.verifySessionCookie.mockReset().mockResolvedValue(user);
  mocks.revokeSession.mockReset().mockResolvedValue(undefined);
  mocks.verifyAppCheckToken.mockReset().mockResolvedValue(false);
  mocks.recordAuthEvent.mockReset().mockResolvedValue(1);
  mocks.ensureUserProfile.mockReset().mockResolvedValue(undefined);
});

describe("POST /api/auth/session (login)", () => {
  it("creates an httpOnly session and audits the login with IP and user agent", async () => {
    const res = await POST(post({ idToken: "x".repeat(40) }));
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/__session=session-cookie/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(mocks.recordAuthEvent).toHaveBeenCalledWith(
      "auth.login",
      { uid: "u1", email: "u1@acme.dev" },
      expect.objectContaining({ ipAddress: "203.0.113.7", userAgent: "TestAgent" }),
      { appCheck: "absent" },
    );
  });

  it("creates or refreshes the user's profile on every successful sign-in", async () => {
    await POST(post({ idToken: "x".repeat(40) }));
    expect(mocks.ensureUserProfile).toHaveBeenCalledWith(user);
  });

  it("does not create a profile when the token is rejected", async () => {
    mocks.createSessionCookie.mockResolvedValue({
      ok: false,
      error: { code: "unauthenticated", message: "Invalid or expired ID token" },
    });
    expect((await POST(post({ idToken: "x".repeat(40) }))).status).toBe(401);
    expect(mocks.ensureUserProfile).not.toHaveBeenCalled();
  });

  it("answers 503 with a friendly message when the server's Firebase Admin setup is broken", async () => {
    mocks.createSessionCookie.mockRejectedValue(
      new Error("Could not load the default credentials. Secret detail"),
    );
    const res = await POST(post({ idToken: "x".repeat(40) }));
    expect(res.status).toBe(503);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("Sign-in is temporarily unavailable");
    expect(body).not.toContain("Secret detail");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("rejects cross-origin requests (CSRF) before anything else", async () => {
    const res = await POST(post({ idToken: "x".repeat(40) }, { origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(mocks.createSessionCookie).not.toHaveBeenCalled();
  });

  it("rate limits sign-in attempts per client IP", async () => {
    for (let i = 0; i < RATE_LIMITS.login.limit; i++)
      expect((await POST(post({ idToken: "x".repeat(40) }))).status).toBe(200);
    const blocked = await POST(post({ idToken: "x".repeat(40) }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await blocked.json()).toEqual({
      error: { code: "rate-limited", message: "Too many sign-in attempts. Try again shortly." },
    });
    // Another IP is unaffected.
    expect(
      (await POST(post({ idToken: "x".repeat(40) }, { "x-forwarded-for": "198.51.100.9" }))).status,
    ).toBe(200);
  });

  it("requires a valid App Check token when enforcement is on", async () => {
    mocks.env.APP_CHECK_ENFORCE = true;
    expect((await POST(post({ idToken: "x".repeat(40) }))).status).toBe(401);
    expect(
      (await POST(post({ idToken: "x".repeat(40) }, { "x-firebase-appcheck": "bad" }))).status,
    ).toBe(401);
    expect(mocks.createSessionCookie).not.toHaveBeenCalled();
    mocks.verifyAppCheckToken.mockResolvedValue(true);
    expect(
      (await POST(post({ idToken: "x".repeat(40) }, { "x-firebase-appcheck": "good" }))).status,
    ).toBe(200);
  });

  it("validates the body and size, and doesn't leak verification details", async () => {
    expect((await POST(post("not json"))).status).toBe(400);
    expect((await POST(post({ wrong: true }))).status).toBe(400);
    expect((await POST(post({ idToken: "x" }, { "content-length": String(100_000) }))).status).toBe(
      413,
    );
    mocks.createSessionCookie.mockResolvedValue({
      ok: false,
      error: { code: "unauthenticated", message: "Sign in again to start a session" },
    });
    const res = await POST(post({ idToken: "x".repeat(40) }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: "unauthenticated", message: "Sign in again to start a session" },
    });
    expect(mocks.recordAuthEvent).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/auth/session (logout)", () => {
  const del = (headers: Record<string, string> = {}) =>
    new NextRequest(`${ORIGIN}/api/auth/session`, {
      method: "DELETE",
      headers: {
        origin: ORIGIN,
        cookie: "__session=abc",
        "x-forwarded-for": "203.0.113.7",
        ...headers,
      },
    });

  it("revokes the session, clears the cookie and audits the logout", async () => {
    const res = await DELETE(del());
    expect(res.status).toBe(204);
    expect(mocks.revokeSession).toHaveBeenCalledWith("abc");
    expect(res.headers.get("set-cookie")).toMatch(/__session=;/);
    expect(mocks.recordAuthEvent).toHaveBeenCalledWith(
      "auth.logout",
      { uid: "u1", email: "u1@acme.dev" },
      expect.objectContaining({ ipAddress: "203.0.113.7" }),
    );
  });

  it("rejects cross-origin logout and skips auditing unknown sessions", async () => {
    expect((await DELETE(del({ origin: "https://evil.example" }))).status).toBe(403);
    mocks.verifySessionCookie.mockResolvedValue(null);
    expect((await DELETE(del())).status).toBe(204);
    expect(mocks.recordAuthEvent).not.toHaveBeenCalled();
  });
});
