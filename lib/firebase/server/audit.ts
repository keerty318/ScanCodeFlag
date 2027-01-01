import "server-only";
import { FieldValue, type Transaction, type WriteBatch } from "firebase-admin/firestore";
import { buildAuditDocument } from "@/domain/audit/audit-document";
import type { AuditEntryInput } from "@/domain/models";
import { getAdminDb } from "@/lib/firebase/server/admin";
import { firestorePaths } from "@/lib/firebase/shared/paths";

function prepare(input: AuditEntryInput) {
  const entry = buildAuditDocument(input);
  const ref = getAdminDb().collection(firestorePaths.auditLogs(entry.organizationId)).doc();
  return { ref, data: { ...entry, timestamp: FieldValue.serverTimestamp() } };
}

/**
 * Stages an audit entry inside a transaction or batch so it commits atomically
 * with the change it records. Preferred for security-sensitive mutations.
 */
export function stageAuditLog(writer: Transaction | WriteBatch, input: AuditEntryInput): string {
  const { ref, data } = prepare(input);
  // Transaction.create and WriteBatch.create share this signature.
  (writer as WriteBatch).create(ref, data);
  return ref.id;
}

/** Writes a standalone audit entry and resolves once it is persisted. */
export async function writeAuditLog(input: AuditEntryInput): Promise<string> {
  const { ref, data } = prepare(input);
  await ref.create(data);
  return ref.id;
}
