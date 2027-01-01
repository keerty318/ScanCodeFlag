import "server-only";
import { FirestoreRateLimiter, type RateLimiter } from "@/domain/security/rate-limit";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";

let limiter: RateLimiter | undefined;

/** Shared, Firestore-backed limiter (works across server instances). */
export function getRateLimiter(): RateLimiter {
  limiter ??= new FirestoreRateLimiter(createAdminDataStore());
  return limiter;
}
