"use client";

import { useEffect, useRef } from "react";
import { useAuth } from "@/hooks/use-auth";

const SESSION_ENDPOINT = "/api/auth/session";

/** True when this document was shown by Back/Forward (from the HTTP cache or the bfcache). */
function isHistoryNavigation(): boolean {
  const entry = performance.getEntriesByType?.("navigation")[0] as
    PerformanceNavigationTiming | undefined;
  return entry?.type === "back_forward";
}

/** Asks the server whether the session cookie is still valid; on 401, leaves for /login. */
async function recheckSession(): Promise<void> {
  try {
    const response = await fetch(SESSION_ENDPOINT, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status === 401) window.location.replace("/login");
  } catch {
    // Offline: keep the page; the next server request re-checks the session anyway.
  }
}

/**
 * Keeps protected pages honest after the session ends. Mounted in the
 * workspace layout; renders nothing.
 *
 * - Back/Forward: browsers may show a protected page from their cache without
 *   asking the server (e.g. Back after signing out). Such pages re-check the
 *   session with the server and go to /login if it has ended.
 * - Signed out elsewhere: when Firebase reports a change from signed-in to
 *   signed-out (another tab signed out, the account was disabled), go to
 *   /login. Only that transition counts, never the initial state, so a
 *   mismatch between browser and server state cannot cause a redirect loop.
 */
export function SessionGuard() {
  const { state } = useAuth();
  const wasAuthenticated = useRef(false);

  useEffect(() => {
    if (isHistoryNavigation()) void recheckSession();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void recheckSession();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (state.status === "authenticated") wasAuthenticated.current = true;
    else if (state.status === "unauthenticated" && wasAuthenticated.current) {
      wasAuthenticated.current = false;
      // Same destination as the account menu's sign-out, which triggers this too.
      window.location.replace("/login");
    }
  }, [state.status]);

  return null;
}
