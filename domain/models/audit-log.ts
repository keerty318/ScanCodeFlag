import { z } from "zod";
import { organizationIdSchema, timestampSchema } from "@/domain/models/common";

export const AUDIT_ACTIONS = [
  "organization.created",
  "organization.updated",
  "member.added",
  "member.role_changed",
  "member.removed",
  "invitation.created",
  "invitation.revoked",
  "repository.connected",
  "repositories.imported",
  "github_account.connected",
  "github_account.disconnected",
  "repository.updated",
  "repository.archived",
  "scan.requested",
  "scan.cancelled",
  "scan.retried",
  "scan.completed",
  "scan.failed",
  "settings.updated",
  "findings.bulk_updated",
  "finding.reviewed",
  "finding.ignored",
  "finding.snoozed",
  "finding.reopened",
  "finding.classification_changed",
  "comment.added",
  "ai.analysis_completed",
  "ai.scan_summary_generated",
  "patch.generated",
  "patch.approved",
  "patch.rejected",
  "patch.stale",
  "cleanup.proposed",
  "cleanup.accepted",
  "cleanup.rejected",
  "cleanup.item_rejected",
  "code_findings.recorded",
  "code_finding.resolved",
  "code_finding.reopened",
  "code_finding.explained",
  "report.downloaded",
  "pull_request.proposed",
  "pull_request.approved",
  "pull_request.rejected",
  "pull_request.opened",
  "pull_request.failed",
  "pull_request.retried",
  "pull_request.commit_reused",
  "pull_request.status_changed",
  "finding.resolved",
  "usage_import.created",
  "integration.connected",
  "integration.disconnected",
  "cleanup.approved",
  "cleanup.rejected",
  "flag.updated",
  "comment.updated",
  "comment.deleted",
  // Legacy (removed demo mode): kept so existing audit history still parses.
  "demo.generated",
  "demo.reset",
  "demo.pull_request_simulated",
  "auth.login",
  "auth.logout",
  "maintenance.snippets_redacted",
  "pull_request.accepted",
  "pull_request.merged",
  "pull_request.merge_failed",
  "pull_request.declined",
] as const;
export const auditActionSchema = z.enum(AUDIT_ACTIONS);
export type AuditAction = z.infer<typeof auditActionSchema>;

const auditMetadataSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

/**
 * Input accepted by audit writers (server/functions only). Callers name the
 * actor and the affected resource; the request's IP address and user agent
 * are added from the request context (domain/security/request-context.ts).
 */
export const auditEntryInputSchema = z.object({
  organizationId: organizationIdSchema,
  action: auditActionSchema,
  actorUid: z.string().min(1),
  actorEmail: z.email().nullable().default(null),
  target: z.object({ type: z.string().min(1), id: z.string().min(1) }).nullable().default(null),
  metadata: auditMetadataSchema.default({}),
  /** Override the request context (e.g. route handlers that already parsed headers). */
  ipAddress: z.string().max(45).nullable().optional(),
  userAgent: z.string().max(300).nullable().optional(),
});
export type AuditEntryInput = z.input<typeof auditEntryInputSchema>;

/**
 * organizations/{organizationId}/auditLogs/{logId} — append-only, server-written.
 * Field names follow the audit specification.
 */
export const auditLogSchema = z.object({
  organizationId: organizationIdSchema,
  actorUserId: z.string().min(1),
  actorEmail: z.email().nullable().default(null),
  action: auditActionSchema,
  resourceType: z.string().min(1).max(60).nullable().default(null),
  resourceId: z.string().min(1).max(200).nullable().default(null),
  metadata: auditMetadataSchema.default({}),
  timestamp: timestampSchema,
  ipAddress: z.string().max(45).nullable().default(null),
  userAgent: z.string().max(300).nullable().default(null),
});
export type AuditLog = z.output<typeof auditLogSchema>;
