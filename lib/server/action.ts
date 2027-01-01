import "server-only";
import { headers } from "next/headers";
import type { Actor } from "@/domain/organizations/types";
import { requestContextFromHeaders } from "@/domain/security/request-context";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { getCurrentUser } from "@/lib/auth/current-user";
import { runAction, type ActionOptions } from "@/lib/server/action-core";
import { getRateLimiter } from "@/lib/server/rate-limiter";
import { toActor } from "@/lib/server/workspace";
import type { ActionResult } from "@/types/common";

/**
 * Wraps every Server Action body: verifies the session cookie, applies the
 * per-user rate limit, records the request context for audit entries, and
 * converts errors into safe results (see runAction).
 */
export async function authenticatedAction<T>(body: (actor: Actor) => Promise<T>, options: ActionOptions = {}): Promise<ActionResult<T>> {
  const user = await getCurrentUser();
  return runAction(
    { actor: user ? toActor(user) : null, context: requestContextFromHeaders(await headers()), limiter: getRateLimiter(), logger: jsonConsoleLogger },
    body,
    options,
  );
}
