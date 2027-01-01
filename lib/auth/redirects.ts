/**
 * Route protection rules shared by proxy.ts (optimistic, cookie-presence only)
 * and tests. Real verification happens in server layouts via getCurrentUser().
 */

export const DEFAULT_AUTHENTICATED_PATH = "/dashboard";
export const LOGIN_PATH = "/login";
export const ONBOARDING_PATH = "/onboarding";

/** Path prefixes that require a signed-in user. */
export const PROTECTED_PREFIXES = [
  "/dashboard",
  "/repositories",
  "/scans",
  "/flags",
  "/findings",
  "/cleanup",
  "/imports",
  "/pull-requests",
  "/evaluation",
  "/audit-log",
  "/settings",
  "/onboarding",
] as const;

/** Public sign-in pages: never a post-login destination. */
export const AUTH_PAGES = ["/login", "/register", "/forgot-password"] as const;

/** Request header set by proxy.ts with the requested path, so server redirects to /login can keep it. */
export const REQUEST_PATH_HEADER = "x-ffm-request-path";

export function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Only same-site relative paths are allowed as post-login destinations, so the
 * `next` parameter can't be abused as an open redirect.
 */
export function safeRedirectPath(
  value: string | null | undefined,
  fallback = DEFAULT_AUTHENTICATED_PATH,
): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return fallback;
  }
  try {
    const url = new URL(value, "http://internal.invalid");
    if (url.origin !== "http://internal.invalid") return fallback;
    // Never send a user back to an auth page after signing in.
    if (AUTH_PAGES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`)))
      return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function loginRedirectUrl(pathWithSearch: string): string {
  const params = new URLSearchParams({ next: safeRedirectPath(pathWithSearch) });
  return `${LOGIN_PATH}?${params.toString()}`;
}
