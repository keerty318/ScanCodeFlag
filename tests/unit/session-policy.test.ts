import { describe, expect, it } from "vitest";
import {
  MAX_SIGN_IN_AGE_SECONDS,
  createSessionRequestSchema,
  isRecentSignIn,
  isSameOrigin,
  sessionCookieOptions,
} from "@/lib/auth/session-policy";

describe("session policy", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const nowSec = now / 1000;

  it("accepts sign-ins within the freshness window", () => {
    expect(isRecentSignIn(nowSec - 10, now)).toBe(true);
    expect(isRecentSignIn(nowSec - MAX_SIGN_IN_AGE_SECONDS, now)).toBe(true);
  });

  it("rejects stale sign-ins and far-future auth times", () => {
    expect(isRecentSignIn(nowSec - MAX_SIGN_IN_AGE_SECONDS - 1, now)).toBe(false);
    expect(isRecentSignIn(nowSec + 3600, now)).toBe(false);
  });

  it("tolerates small clock skew", () => {
    expect(isRecentSignIn(nowSec + 30, now)).toBe(true);
  });

  it("enforces same-origin requests", () => {
    expect(
      isSameOrigin("https://app.example.com", "https://app.example.com/api/auth/session"),
    ).toBe(true);
    expect(isSameOrigin("https://evil.example", "https://app.example.com/api/auth/session")).toBe(
      false,
    );
    expect(isSameOrigin("http://app.example.com", "https://app.example.com/x")).toBe(false);
    expect(isSameOrigin(null, "https://app.example.com/x")).toBe(false);
    expect(isSameOrigin("not a url", "https://app.example.com/x")).toBe(false);
  });

  it("validates the session request body", () => {
    expect(createSessionRequestSchema.safeParse({ idToken: "x".repeat(40) }).success).toBe(true);
    expect(createSessionRequestSchema.safeParse({ idToken: "" }).success).toBe(false);
    expect(createSessionRequestSchema.safeParse({}).success).toBe(false);
  });

  it("builds httpOnly, lax cookies", () => {
    expect(sessionCookieOptions(100, true)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 100,
    });
  });
});
