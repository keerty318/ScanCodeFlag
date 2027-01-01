import { FieldValue, type Transaction, type WriteBatch } from "firebase-admin/firestore";
import { z } from "zod";
import { adminDb } from "./admin.js";
import { paths } from "./paths.js";

/**
 * Mirrors domain/audit/audit-document.ts (the app's audit writer): the stored
 * document uses the audit field names actorUserId, resourceType, resourceId,
 * timestamp, ipAddress and userAgent, and secret-looking metadata is redacted.
 */
export const auditEntrySchema = z.object({
  organizationId: z.string().min(1),
  action: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
  actorUserId: z.string().min(1),
  actorEmail: z.email().nullable().default(null),
  resourceType: z.string().min(1).max(60).nullable().default(null),
  resourceId: z.string().min(1).max(200).nullable().default(null),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
  ipAddress: z.string().max(45).nullable().default(null),
  userAgent: z.string().max(300).nullable().default(null),
});
export type AuditEntry = z.input<typeof auditEntrySchema>;

const SECRET_KEY = /(token|secret|password|passwd|credential|authorization|cookie|private_?key|api_?key|signature)$/i;

export function redactMetadata(metadata: Record<string, string | number | boolean | null>) {
  return Object.fromEntries(Object.entries(metadata).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[REDACTED]" : v]));
}

/** Stages an append-only audit entry in the same transaction/batch as the change. */
export function stageAuditLog(writer: Transaction | WriteBatch, input: AuditEntry): string {
  const entry = auditEntrySchema.parse(input);
  const ref = adminDb().collection(paths.auditLogs(entry.organizationId)).doc();
  (writer as WriteBatch).create(ref, { ...entry, metadata: redactMetadata(entry.metadata), timestamp: FieldValue.serverTimestamp() });
  return ref.id;
}
