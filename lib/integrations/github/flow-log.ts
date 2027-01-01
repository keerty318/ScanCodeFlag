import "server-only";
import { NextResponse } from "next/server";

/**
 * Redirects in the GitHub connection flow, logged safely: the route, the
 * destination's host and path, and why. Query strings are dropped (they carry
 * the state, one-time codes and the typed account), except the app's own fixed
 * `github` / `github_error` codes.
 */
export function describeRedirect(from: string, to: string | URL, reason: string): Record<string, string> {
  const url = new URL(String(to), "http://app.local");
  const target = url.host === "app.local" ? url.pathname : `${url.origin}${url.pathname}`;
  const code = url.searchParams.get("github_error") ?? url.searchParams.get("github");
  return { from, to: target, reason, ...(code && /^[a-z_]{1,40}$/.test(code) ? { result: code } : {}) };
}

export function githubRedirect(from: string, to: string | URL, reason: string): NextResponse {
  console.info("GitHub flow redirect", JSON.stringify(describeRedirect(from, to, reason)));
  return NextResponse.redirect(to);
}
