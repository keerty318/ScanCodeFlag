import { auditEntryInputSchema, type AuditEntryInput, type AuditLog } from "@/domain/models/audit-log";
import { currentRequestContext, sanitizeIp, sanitizeUserAgent } from "@/domain/security/request-context";

/**
 * Builds the stored audit document (every writer goes through this): spec
 * field names, request IP / user agent from the request context, and
 * metadata with secret-looking keys and values redacted. The caller adds
 * `timestamp` with its server-timestamp sentinel.
 */

const SECRET_KEY = /(token|secret|password|passwd|credential|authorization|cookie|private_?key|api_?key|signature)$/i;
const SECRET_VALUE = /^(ghs_|ghp_|gho_|github_pat_|sk-|sk_live_|xox[abp]-|AIza)|^Bearer\s|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const MAX_STRING = 500;

export const REDACTED = "[REDACTED]";

export function redactAuditMetadata(metadata: Record<string, string | number | boolean | null>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(metadata).slice(0, 50)) {
    if (SECRET_KEY.test(key)) out[key] = REDACTED;
    else if (typeof value === "string") out[key] = SECRET_VALUE.test(value) ? REDACTED : value.slice(0, MAX_STRING);
    else out[key] = value;
  }
  return out;
}

export function buildAuditDocument(input: AuditEntryInput): Omit<AuditLog, "timestamp"> {
  const entry = auditEntryInputSchema.parse(input);
  const context = currentRequestContext();
  return {
    organizationId: entry.organizationId,
    actorUserId: entry.actorUid,
    actorEmail: entry.actorEmail,
    action: entry.action,
    resourceType: entry.target?.type.slice(0, 60) ?? null,
    resourceId: entry.target?.id.slice(0, 200) ?? null,
    metadata: redactAuditMetadata(entry.metadata),
    ipAddress: sanitizeIp(entry.ipAddress ?? context?.ipAddress),
    userAgent: sanitizeUserAgent(entry.userAgent ?? context?.userAgent),
  };
}
