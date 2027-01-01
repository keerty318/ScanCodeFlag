import { createHash } from "node:crypto";
import { z } from "zod";
import { collectionRef, docRef, type DataStore } from "@/domain/data/store";
import { timestampSchema } from "@/domain/models/common";

/**
 * Rate limiting architecture: fixed-window counters behind a small port.
 *   - FirestoreRateLimiter: shared across server instances (top-level
 *     `rateLimits` collection, server-only; documents expire via a Firestore
 *     TTL policy on `expiresAt`). Keys are hashed, so no user ids or IPs are
 *     stored in document ids.
 *   - MemoryRateLimiter: tests and single-process tools.
 * Policies are applied per user (Server Actions) or per client IP (login).
 */

export interface RateLimitPolicy {
  name: string;
  limit: number;
  windowMs: number;
}

export const RATE_LIMITS = {
  /** Sign-in attempts per client IP. */
  login: { name: "login", limit: 10, windowMs: 60_000 },
  /** Any authenticated mutation, per user. */
  mutation: { name: "mutation", limit: 120, windowMs: 60_000 },
  /** Costly operations (scans, uploads, patch generation, PR creation, provider listings), per user. */
  expensive: { name: "expensive", limit: 30, windowMs: 10 * 60_000 },
} as const satisfies Record<string, RateLimitPolicy>;
export type RateLimitName = keyof typeof RATE_LIMITS;

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** When the current window resets (ms from now); 0 when allowed and fresh. */
  retryAfterMs: number;
}

export interface RateLimiter {
  consume(policy: RateLimitPolicy, key: string): Promise<RateLimitDecision>;
}

export function rateLimitDocId(policy: RateLimitPolicy, key: string): string {
  return createHash("sha256").update(`${policy.name}\u0000${key}`).digest("hex").slice(0, 40);
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly now: () => Date = () => new Date()) {}

  async consume(policy: RateLimitPolicy, key: string): Promise<RateLimitDecision> {
    const id = rateLimitDocId(policy, key);
    const now = this.now().getTime();
    const current = this.windows.get(id);
    if (!current || now - current.start >= policy.windowMs) {
      this.windows.set(id, { start: now, count: 1 });
      return { allowed: true, remaining: policy.limit - 1, retryAfterMs: 0 };
    }
    const retryAfterMs = current.start + policy.windowMs - now;
    if (current.count >= policy.limit) return { allowed: false, remaining: 0, retryAfterMs };
    current.count++;
    return { allowed: true, remaining: policy.limit - current.count, retryAfterMs: 0 };
  }
}

const rateLimitSchema = z.object({
  policy: z.string(),
  count: z.number().int().min(0),
  windowStart: timestampSchema,
  expiresAt: timestampSchema,
});
const rateLimits = collectionRef("rateLimits", rateLimitSchema);

export class FirestoreRateLimiter implements RateLimiter {
  constructor(
    private readonly store: DataStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async consume(policy: RateLimitPolicy, key: string): Promise<RateLimitDecision> {
    const ref = docRef(rateLimits, rateLimitDocId(policy, key));
    return this.store.runTransaction(async (tx) => {
      const now = this.now();
      const snap = await tx.get(ref);
      const fresh = !snap || now.getTime() - snap.data.windowStart.getTime() >= policy.windowMs;
      if (fresh) {
        tx.set(ref, { policy: policy.name, count: 1, windowStart: now, expiresAt: new Date(now.getTime() + policy.windowMs) });
        return { allowed: true, remaining: policy.limit - 1, retryAfterMs: 0 };
      }
      const retryAfterMs = snap.data.windowStart.getTime() + policy.windowMs - now.getTime();
      if (snap.data.count >= policy.limit) return { allowed: false, remaining: 0, retryAfterMs };
      tx.update(ref, { count: snap.data.count + 1 });
      return { allowed: true, remaining: policy.limit - snap.data.count - 1, retryAfterMs: 0 };
    });
  }
}

/** Fails open (allows) if the limiter itself errors: availability over strictness, but logged by callers. */
export async function consumeSafely(limiter: RateLimiter, policy: RateLimitPolicy, key: string, onError: (error: unknown) => void): Promise<RateLimitDecision> {
  try {
    return await limiter.consume(policy, key);
  } catch (error) {
    onError(error);
    return { allowed: true, remaining: policy.limit, retryAfterMs: 0 };
  }
}
