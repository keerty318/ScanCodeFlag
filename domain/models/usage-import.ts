import { z } from "zod";
import {
  docIdSchema,
  environmentSchema,
  errorInfoSchema,
  nullableTimestampSchema,
  orgOwnedSchema,
  timestampSchema,
  type TransitionMap,
} from "@/domain/models/common";
import { flagKeySchema } from "@/domain/models/feature-flag";

/** How the usage data arrived. */
/** `demo` is legacy (removed demo mode): such imports are kept but never listed or used. */
export const USAGE_IMPORT_FORMATS = ["csv", "json", "demo", "api"] as const;
export type UsageImportFormat = (typeof USAGE_IMPORT_FORMATS)[number];

export const USAGE_IMPORT_STATUSES = ["pending", "processing", "completed", "failed"] as const;
export type UsageImportStatus = (typeof USAGE_IMPORT_STATUSES)[number];

export const USAGE_IMPORT_STATUS_LABELS: Record<UsageImportStatus, string> = {
  pending: "Pending",
  processing: "Processing",
  completed: "Completed",
  failed: "Failed",
};

/** pending → processing → completed | failed. Only `pending` can start processing (no double runs). */
export const USAGE_IMPORT_TRANSITIONS: TransitionMap<UsageImportStatus> = {
  pending: ["processing", "failed"],
  processing: ["completed", "failed"],
  completed: [],
  failed: [],
};

export const MAX_USAGE_IMPORT_BYTES = 10 * 1024 * 1024;
/** Row errors kept on the import document (the total is always counted). */
export const MAX_STORED_ROW_ERRORS = 100;

export const rowErrorSchema = z.object({
  /** CSV: spreadsheet row (header = 1). JSON: 1-based array index. */
  row: z.number().int().min(1),
  field: z.string().max(50).nullable(),
  message: z.string().max(300),
});
export type RowError = z.infer<typeof rowErrorSchema>;

/** organizations/{organizationId}/usageImports/{importId} */
export const usageImportSchema = orgOwnedSchema.extend({
  format: z.enum(USAGE_IMPORT_FORMATS),
  /** Display name only (sanitized). Never used to build storage paths. */
  fileName: z.string().min(1).max(200),
  /** organizations/{organizationId}/imports/{importId}.{csv|json}; null for api (and legacy demo imports). Deleted after processing. */
  storagePath: z.string().max(300).nullable().default(null),
  contentType: z.string().max(100).nullable().default(null),
  sizeBytes: z.number().int().min(0).max(MAX_USAGE_IMPORT_BYTES).nullable().default(null),
  status: z.enum(USAGE_IMPORT_STATUSES),
  totalRows: z.number().int().min(0).nullable().default(null),
  validRows: z.number().int().min(0).nullable().default(null),
  invalidRows: z.number().int().min(0).nullable().default(null),
  /** Distinct flags and (flag, environment, repository) aggregates written. */
  flagCount: z.number().int().min(0).nullable().default(null),
  aggregateCount: z.number().int().min(0).nullable().default(null),
  errorCount: z.number().int().min(0).default(0),
  errors: z.array(rowErrorSchema).max(MAX_STORED_ROW_ERRORS).default([]),
  /** File-level failure (unreadable file, missing columns, …). */
  error: errorInfoSchema.nullable().default(null),
  uploadedBy: z.string().min(1),
  startedAt: nullableTimestampSchema,
  completedAt: nullableTimestampSchema,
  /** Observation period: earliest and latest timestamp among the valid rows. */
  observedFrom: nullableTimestampSchema,
  observedTo: nullableTimestampSchema,
});
export type UsageImport = z.output<typeof usageImportSchema>;

/**
 * organizations/{organizationId}/usageImports/{importId}/aggregates/{aggregateId}
 * Per (flag, environment, repository) totals. Raw rows — which may contain
 * user identifiers — are never stored; unique actors are only counted.
 */
export const usageAggregateSchema = z.object({
  organizationId: docIdSchema,
  importId: docIdSchema,
  flagKey: flagKeySchema,
  environment: environmentSchema,
  repositoryId: docIdSchema.nullable(),
  evaluations: z.number().int().min(0),
  enabledEvaluations: z.number().int().min(0),
  disabledEvaluations: z.number().int().min(0),
  uniqueActors: z.number().int().min(0),
  firstSeenAt: timestampSchema,
  lastSeenAt: timestampSchema,
  createdAt: timestampSchema,
});
export type UsageAggregate = z.output<typeof usageAggregateSchema>;
