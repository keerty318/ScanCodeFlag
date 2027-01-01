import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * GitHub webhook signature check: `X-Hub-Signature-256: sha256=<hex HMAC of
 * the raw body with the webhook secret>`, compared in constant time.
 */
export function isValidWebhookSignature(
  secret: string,
  rawBody: string,
  header: string | null,
): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Largest payload accepted (GitHub caps webhook payloads at 25 MB; ours are small). */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
