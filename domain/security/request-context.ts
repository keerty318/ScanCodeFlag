import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";

/**
 * Per-request security context (client IP, user agent, correlation id),
 * propagated with AsyncLocalStorage so audit entries written deep inside
 * services carry it without threading parameters through every call.
 * Set by authenticatedAction and the API route handlers; empty in background
 * jobs (scan worker, PR sync), whose audit entries record a system actor.
 */
export interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentRequestContext(): RequestContext | null {
  return storage.getStore() ?? null;
}

/** A valid IPv4/IPv6 address, or null (never trusts arbitrary header text). */
export function sanitizeIp(value: string | null | undefined): string | null {
  if (!value) return null;
  const ip = value.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  return isIP(ip) ? ip : null;
}

/** Printable, length-limited user agent. */
export function sanitizeUserAgent(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 300);
  return clean || null;
}

/**
 * Client IP from proxy headers. Firebase App Hosting / Cloud Run append the
 * connecting address to X-Forwarded-For; the left-most entry is the client.
 */
export function clientIpFromHeaders(headers: { get(name: string): string | null }): string | null {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0];
  return sanitizeIp(forwarded) ?? sanitizeIp(headers.get("x-real-ip"));
}

export function requestContextFromHeaders(headers: { get(name: string): string | null }): RequestContext {
  return {
    ipAddress: clientIpFromHeaders(headers),
    userAgent: sanitizeUserAgent(headers.get("user-agent")),
    requestId: headers.get("x-cloud-trace-context")?.split("/")[0]?.slice(0, 64) ?? null,
  };
}
