import { timingSafeEqual } from "node:crypto";

/** Constant-time check of the worker secret sent by Cloud Tasks. */
export function isValidWorkerSecret(expected: string | undefined, received: string | null): boolean {
  if (!expected || !received) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}
