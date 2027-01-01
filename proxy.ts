import { NextResponse, type NextRequest } from "next/server";
import { REQUEST_PATH_HEADER, isProtectedPath, loginRedirectUrl } from "@/lib/auth/redirects";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-policy";

/**
 * Optimistic route protection: requests to protected routes without a session
 * cookie are redirected to /login before rendering. This only checks that the
 * cookie exists. Server layouts verify it with the Admin SDK, and Security
 * Rules guard the data.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (isProtectedPath(pathname) && !request.cookies.has(SESSION_COOKIE_NAME)) {
    return NextResponse.redirect(new URL(loginRedirectUrl(`${pathname}${search}`), request.url));
  }
  // Always overwrite the header so a client can't supply its own value.
  const headers = new Headers(request.headers);
  headers.set(REQUEST_PATH_HEADER, `${pathname}${search}`);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  // Skip Next internals, API routes and static files.
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\.[\\w]+$).*)"],
};
