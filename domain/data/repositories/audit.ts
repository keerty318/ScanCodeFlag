import { orgCollection } from "@/domain/data/collections";
import { docRef, serverTimestamp, type DataStore, type WriteOps } from "@/domain/data/store";
import { buildAuditDocument } from "@/domain/audit/audit-document";
import type { AuditEntryInput } from "@/domain/models";

/**
 * Stages an append-only audit entry in the same transaction/batch as the
 * change it records, so the change and its audit trail commit together.
 */
export function stageAuditLog(store: DataStore, writer: WriteOps, input: AuditEntryInput): string {
  const entry = buildAuditDocument(input);
  const collection = orgCollection(entry.organizationId, "auditLogs");
  const ref = docRef(collection, store.newId(collection));
  writer.create(ref, { ...entry, timestamp: serverTimestamp() });
  return ref.id;
}
