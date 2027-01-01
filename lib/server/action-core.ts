import { randomBytes } from "node:crypto";
import { isMissingBucketError } from "@/domain/data/file-store";
import { isServiceError } from "@/domain/organizations/errors";
import type { Actor } from "@/domain/organizations/types";
import { runWithRequestContext, type RequestContext } from "@/domain/security/request-context";
import { RATE_LIMITS, consumeSafely, type RateLimitName, type RateLimiter } from "@/domain/security/rate-limit";
import type { StructuredLogger } from "@/domain/scans/logger";
import type { ActionResult } from "@/types/common";

/**
 * Framework-independent core of every Server Action (see lib/server/action.ts):
 *   1. authentication: no actor → "unauthenticated"
 *   2. rate limiting per user and policy → "rate-limited"
 *   3. the body runs inside the request context (IP / user agent for audit logs)
 *   4. errors: ServiceErrors return their safe message; anything else is logged
 *      server-side with a reference id and returned as a generic message —
 *      never a stack trace, provider response or secret.
 * Authorization and input validation happen in the domain services, which
 * every action calls (they re-check membership and role in Firestore).
 */
export interface ActionDeps {
  actor: Actor | null;
  context: RequestContext;
  limiter: RateLimiter;
  logger: StructuredLogger;
}

export interface ActionOptions {
  /** Rate limit policy for this action (default: mutation). */
  rateLimit?: RateLimitName;
}

export async function runAction<T>(deps: ActionDeps, body: (actor: Actor) => Promise<T>, options: ActionOptions = {}): Promise<ActionResult<T>> {
  if (!deps.actor) {
    return { ok: false, error: { code: "unauthenticated", message: "Your session has expired. Sign in again." } };
  }
  const actor = deps.actor;
  const policy = RATE_LIMITS[options.rateLimit ?? "mutation"];
  const decision = await consumeSafely(deps.limiter, policy, actor.uid, (error) =>
    deps.logger.log({ severity: "ERROR", message: "Rate limiter unavailable; allowing request", policy: policy.name, error: errorSummary(error) }),
  );
  if (!decision.allowed) {
    deps.logger.log({ severity: "WARNING", message: "Rate limit exceeded", policy: policy.name, uid: actor.uid, ipAddress: deps.context.ipAddress });
    const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    return { ok: false, error: { code: "rate-limited", message: `Too many requests. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.` } };
  }

  try {
    return { ok: true, data: await runWithRequestContext(deps.context, () => body(actor)) };
  } catch (error) {
    if (isServiceError(error)) return { ok: false, error: { code: error.code, message: error.message } };
    const reference = randomBytes(6).toString("hex");
    if (isMissingIndexError(error)) {
      deps.logger.log({ severity: "ERROR", message: "Firestore index missing", reference, uid: actor.uid, requestId: deps.context.requestId, error: errorSummary(error) });
      return { ok: false, error: { code: "unavailable", message: `${MISSING_INDEX_MESSAGE} (Reference ${reference})` } };
    }
    if (isMissingBucketError(error)) {
      deps.logger.log({ severity: "ERROR", message: "Cloud Storage bucket missing", reference, uid: actor.uid, requestId: deps.context.requestId, error: errorSummary(error) });
      return { ok: false, error: { code: "unavailable", message: `${MISSING_BUCKET_MESSAGE} (Reference ${reference})` } };
    }
    deps.logger.log({ severity: "ERROR", message: "Server action failed", reference, uid: actor.uid, requestId: deps.context.requestId, error: errorSummary(error) });
    return { ok: false, error: { code: "internal", message: `Something went wrong. Please try again. (Reference ${reference})` } };
  }
}

export const MISSING_BUCKET_MESSAGE =
  "The optional report cache is turned on (REPORT_STORAGE=firebase), but its Cloud Storage bucket doesn't exist. An admin can set REPORT_STORAGE=none (nothing else needs Storage) or enable Storage in the Firebase console.";

export const MISSING_INDEX_MESSAGE =
  "The database isn't fully set up: a Firestore index this action needs hasn't been deployed. An admin must deploy the indexes (npm run deploy:indexes) and wait for them to finish building.";

/**
 * Firestore's "The query requires an index" (gRPC FAILED_PRECONDITION, 9): the
 * project lacks a composite index from firebase/firestore.indexes.json. It is a
 * setup problem, not a transient one, so it gets its own message instead of
 * "try again".
 */
export function isMissingIndexError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (code === 9 || code === "failed-precondition" || code === "FAILED_PRECONDITION") && typeof message === "string" && /requires an index/i.test(message);
}

/** Error name and a truncated message for server logs (redacted by the logger). */
export function errorSummary(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 500);
  return typeof error === "string" ? error.slice(0, 500) : "unknown error";
}
