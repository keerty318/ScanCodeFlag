// @vitest-environment node
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import {
  REQUEST_PATH_HEADER,
  isProtectedPath,
  loginRedirectUrl,
  safeRedirectPath,
} from "@/lib/auth/redirects";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-policy";
import { config, proxy } from "@/proxy";

describe("safeRedirectPath", () => {
  it("keeps same-site relative paths with query and hash", () => {
    expect(safeRedirectPath("/flags?status=stale#top")).toBe("/flags?status=stale#top");
    expect(safeRedirectPath("/onboarding?invite=org.abc")).toBe("/onboarding?invite=org.abc");
  });

  it.each([
    "https://evil.example/phish",
    "//evil.example",
    "/\\evil.example",
    "javascript:alert(1)",
    "dashboard",
    "",
    null,
    undefined,
  ])("falls back for unsafe value %j", (value) => {
    expect(safeRedirectPath(value)).toBe("/dashboard");
    expect(safeRedirectPath(value, "/onboarding")).toBe("/onboarding");
  });
});

describe("safeRedirectPath: auth pages", () => {
  it.each(["/login", "/login?next=/login", "/register", "/register/x", "/forgot-password"])(
    "never sends a signed-in user back to %s",
    (value) => expect(safeRedirectPath(value)).toBe("/dashboard"),
  );
});

describe("isProtectedPath", () => {
  it.each([
    "/dashboard",
    "/repositories",
    "/repositories/repo-1",
    "/scans",
    "/scans/scan-1",
    "/flags",
    "/flags/abc",
    "/findings",
    "/findings/123",
    "/imports",
    "/pull-requests",
    "/settings",
    "/settings/team",
    "/settings/integrations",
    "/settings/rules",
    "/audit-log",
    "/evaluation",
    "/onboarding",
  ])("protects %s", (p) => {
    expect(isProtectedPath(p)).toBe(true);
  });

  it.each([
    "/",
    "/login",
    "/register",
    "/forgot-password",
    "/dashboards-public",
    "/api/auth/session",
  ])("leaves %s public", (p) => expect(isProtectedPath(p)).toBe(false));
});

describe("proxy", () => {
  const request = (path: string, withSession = false) => {
    const req = new NextRequest(new URL(path, "https://app.example"));
    if (withSession) req.cookies.set(SESSION_COOKIE_NAME, "cookie-value");
    return req;
  };

  it("redirects anonymous users to /login, preserving the destination", () => {
    const res = proxy(request("/settings/team?tab=invites"));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe("/settings/team?tab=invites");
  });

  it("preserves invite links through sign-in", () => {
    const res = proxy(request("/onboarding?invite=org1.token"));
    expect(new URL(res.headers.get("location")!).searchParams.get("next")).toBe(
      "/onboarding?invite=org1.token",
    );
  });

  it("lets requests with a session cookie through (verified later by the layout)", () => {
    const res = proxy(request("/dashboard", true));
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes the requested path to server layouts and overwrites spoofed values", () => {
    const req = request("/findings/123?tab=evidence", true);
    req.headers.set(REQUEST_PATH_HEADER, "/evil");
    const res = proxy(req);
    expect(res.headers.get(`x-middleware-request-${REQUEST_PATH_HEADER}`)).toBe(
      "/findings/123?tab=evidence",
    );
  });

  it("does not touch public pages", () => {
    expect(proxy(request("/login")).headers.get("location")).toBeNull();
    expect(proxy(request("/")).headers.get("location")).toBeNull();
  });

  it("excludes API routes and static assets from the matcher", () => {
    const pattern = new RegExp(`^${config.matcher[0]}$`);
    expect(pattern.test("/dashboard")).toBe(true);
    expect(pattern.test("/api/auth/session")).toBe(false);
    expect(pattern.test("/_next/static/chunk.js")).toBe(false);
    expect(pattern.test("/favicon.ico")).toBe(false);
  });

  it("builds encoded login URLs", () => {
    expect(loginRedirectUrl("/flags?a=1&b=2")).toBe("/login?next=%2Fflags%3Fa%3D1%26b%3D2");
  });
});
