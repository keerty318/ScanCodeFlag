import { z } from "zod";
import {
  branchSchema,
  docIdSchema,
  nullableTimestampSchema,
  orgOwnedSchema,
  RISK_LEVELS,
  timestampSchema,
  type TransitionMap,
} from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";

/**
 * Asynchronous scan lifecycle.
 *
 *   created → queued → fetching_repository → detecting_flags → loading_usage_logs
 *           → computing_metrics → ai_enrichment → generating_findings → completed
 *
 * Terminal alternatives: failed, cancelled, partially_completed (finished, but a
 * non-critical stage — usage loading or AI enrichment — degraded).
 */
export const SCAN_STAGES = [
  "created",
  "queued",
  "fetching_repository",
  "detecting_flags",
  "loading_usage_logs",
  "computing_metrics",
  "ai_enrichment",
  "generating_findings",
  "completed",
  "failed",
  "cancelled",
  "partially_completed",
] as const;
export type ScanStage = (typeof SCAN_STAGES)[number];

/** Stages that do work, in order. */
export const WORK_STAGES = [
  "fetching_repository",
  "detecting_flags",
  "loading_usage_logs",
  "computing_metrics",
  "ai_enrichment",
  "generating_findings",
] as const satisfies readonly ScanStage[];
export type WorkStage = (typeof WORK_STAGES)[number];

export const TERMINAL_STAGES = ["completed", "failed", "cancelled", "partially_completed"] as const satisfies readonly ScanStage[];

export const SCAN_STAGE_LABELS: Record<ScanStage, string> = {
  created: "Created",
  queued: "Queued",
  fetching_repository: "Fetching repository",
  detecting_flags: "Detecting flags",
  loading_usage_logs: "Loading usage logs",
  computing_metrics: "Computing metrics",
  ai_enrichment: "AI enrichment",
  generating_findings: "Generating findings",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  partially_completed: "Partially completed",
};

const CANCELLABLE = ["cancelled", "failed"] as const;

export const SCAN_STAGE_TRANSITIONS: TransitionMap<ScanStage> = {
  created: ["queued", ...CANCELLABLE],
  queued: ["fetching_repository", ...CANCELLABLE],
  fetching_repository: ["detecting_flags", ...CANCELLABLE],
  detecting_flags: ["loading_usage_logs", ...CANCELLABLE],
  loading_usage_logs: ["computing_metrics", ...CANCELLABLE],
  computing_metrics: ["ai_enrichment", ...CANCELLABLE],
  ai_enrichment: ["generating_findings", ...CANCELLABLE],
  generating_findings: ["completed", "partially_completed", ...CANCELLABLE],
  completed: [],
  failed: [],
  cancelled: [],
  partially_completed: [],
};

/** Coarse status, stored for indexed queries ("active scans for this repo"). */
export const SCAN_STATUSES = ["pending", "running", "completed", "partially_completed", "failed", "cancelled"] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

export function statusForStage(stage: ScanStage): ScanStatus {
  if (stage === "created" || stage === "queued") return "pending";
  if (stage === "completed" || stage === "partially_completed" || stage === "failed" || stage === "cancelled") return stage;
  return "running";
}

export const isTerminalStage = (stage: ScanStage) => (TERMINAL_STAGES as readonly string[]).includes(stage);
export const isActiveStatus = (status: ScanStatus) => status === "pending" || status === "running";

export const SCAN_TRIGGERS = ["manual", "scheduled", "webhook", "retry"] as const;

export const MAX_SCAN_MESSAGES = 50;

export const scanMessageSchema = z.object({
  code: z.string().min(1).max(80),
  message: z.string().max(500),
  stage: z.enum(SCAN_STAGES),
  at: timestampSchema,
});
export const scanErrorSchema = scanMessageSchema.extend({ retryable: z.boolean() });
export type ScanMessage = z.output<typeof scanMessageSchema>;
export type ScanError = z.output<typeof scanErrorSchema>;

/** Resume point for the stage being processed (e.g. file batch cursor). */
export const scanCheckpointSchema = z.object({
  stage: z.enum(SCAN_STAGES),
  /** Next file index for detecting_flags. */
  cursor: z.number().int().min(0).default(0),
  batches: z.number().int().min(0).default(0),
});

/** organizations/{organizationId}/scans/{scanId} */
export const scanSummarySchema = z.object({
  flags: z.number().int().min(0),
  byClassification: z.record(z.enum(HEALTH_CLASSIFICATIONS), z.number().int().min(0)),
  byRisk: z.record(z.enum(RISK_LEVELS), z.number().int().min(0)),
  cleanupOpportunities: z.number().int().min(0),
});
export type ScanSummary = z.output<typeof scanSummarySchema>;

/**
 * Repository-level AI summary of the scan's persisted findings (advisory).
 * Always records why it is missing, so the UI never guesses: "disabled" (the
 * organization turned AI off), "unavailable" (no provider configured),
 * "skipped" (budget or nothing to summarise), "failed" (provider or validation).
 */
const summaryText = (max: number) => z.string().max(max);
export const SCAN_AI_SUMMARY_STATUSES = ["succeeded", "failed", "disabled", "unavailable", "skipped"] as const;
export const scanAiSummarySchema = z.object({
  status: z.enum(SCAN_AI_SUMMARY_STATUSES),
  /** Why there is no summary (failed / disabled / unavailable / skipped); null on success. */
  reason: summaryText(400).nullable().default(null),
  overview: summaryText(1200).nullable().default(null),
  keyPoints: z
    .array(
      z.object({
        text: summaryText(400),
        /** Findings the point is based on: only refs that exist in this scan's input are kept. */
        refs: z.array(z.object({ kind: z.enum(["code_finding", "flag"]), id: docIdSchema, label: summaryText(300) })).max(10),
      }),
    )
    .max(8)
    .default([]),
  riskSummary: summaryText(1000).nullable().default(null),
  cleanupSummary: summaryText(1000).nullable().default(null),
  uncertainty: summaryText(800).nullable().default(null),
  nextSteps: z.array(summaryText(300)).max(6).default([]),
  /** What the summary was based on: all findings vs those sent (the rest were left out for size). */
  basis: z
    .object({ codeFindings: z.number().int().min(0), flagFindings: z.number().int().min(0), sentCodeFindings: z.number().int().min(0), sentFlagFindings: z.number().int().min(0) })
    .nullable()
    .default(null),
  /** Refs the model cited that weren't in its input (dropped, never shown). */
  droppedReferences: z.number().int().min(0).default(0),
  provider: summaryText(60).nullable().default(null),
  model: summaryText(100).nullable().default(null),
  promptVersion: summaryText(40).nullable().default(null),
  inputTokens: z.number().int().min(0).nullable().default(null),
  outputTokens: z.number().int().min(0).nullable().default(null),
  generatedAt: timestampSchema,
});
export type ScanAiSummary = z.output<typeof scanAiSummarySchema>;

export const scanSchema = orgOwnedSchema.extend({
  repositoryId: docIdSchema,
  repositoryFullName: z.string().min(3).max(201),
  branch: branchSchema,
  commitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  trigger: z.enum(SCAN_TRIGGERS),
  requestedBy: z.string().min(1),
  correlationId: z.string().min(8).max(64),

  currentStage: z.enum(SCAN_STAGES),
  status: z.enum(SCAN_STATUSES),
  progress: z.number().min(0).max(100),

  totalFiles: z.number().int().min(0).nullable().default(null),
  filesScanned: z.number().int().min(0).default(0),
  flagsDetected: z.number().int().min(0).default(0),
  findingsGenerated: z.number().int().min(0).default(0),
  warnings: z.array(scanMessageSchema).max(MAX_SCAN_MESSAGES).default([]),
  errors: z.array(scanErrorSchema).max(MAX_SCAN_MESSAGES).default([]),

  startedAt: nullableTimestampSchema,
  completedAt: nullableTimestampSchema,
  durationMs: z.number().int().min(0).nullable().default(null),

  /** Automatic retries of the current stage. */
  attempt: z.number().int().min(0).default(0),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  /** Manual retry lineage: the scan this one retries, and the scan that retried this one. */
  retryOf: docIdSchema.nullable().default(null),
  retriedBy: docIdSchema.nullable().default(null),

  /** Non-critical stages that degraded (usage loading, AI); any → partially_completed. */
  degradedStages: z.array(z.enum(SCAN_STAGES)).max(12).default([]),
  /** Classification counts at completion (dashboard trend source). */
  summary: scanSummarySchema.nullable().default(null),
  /** Commit activity of the scanned branch (repository-activity signal); null when unavailable. */
  repositoryActivity: z
    .object({ lastCommitAt: timestampSchema.nullable(), commitsLast90Days: z.number().int().min(0), truncated: z.boolean() })
    .nullable()
    .default(null),
  /** Unused-code analysis results (JavaScript/TypeScript, Python); null before generating_findings or for older scans. */
  codeAnalysis: z
    .object({
      version: z.string().max(40),
      modules: z.number().int().min(0),
      analysed: z.number().int().min(0),
      findings: z.number().int().min(0),
      actionable: z.number().int().min(0),
      byKind: z.record(z.string(), z.number().int().min(0)),
      byLanguage: z.record(z.string(), z.number().int().min(0)).default({}),
      limitations: z.array(z.string().max(400)).max(10),
    })
    .nullable()
    .default(null),
  /** What the scan did with every file on the branch (see domain/scans/coverage.ts). */
  coverage: z
    .object({
      discovered: z.number().int().min(0),
      eligible: z.number().int().min(0),
      analyzed: z.number().int().min(0),
      skipped: z.number().int().min(0),
      failed: z.number().int().min(0),
      byReason: z.record(z.string(), z.number().int().min(0)),
      byLanguage: z.record(z.string(), z.number().int().min(0)),
      /** Analyzed files per analysis depth: full / file_level / references / flags_only. */
      byDepth: z.record(z.string(), z.number().int().min(0)).default({}),
      listingTruncated: z.boolean(),
      complete: z.boolean(),
    })
    .nullable()
    .default(null),
  /** The CSV report generated when the scan finished (Storage path, hash, row count). */
  report: z
    .object({
      path: z.string().max(300),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      rows: z.number().int().min(0),
      bytes: z.number().int().min(0),
      version: z.string().max(40),
      /** The scan status written in the report's status row (null for reports before scan-report-v4). */
      scanStatus: z.enum(SCAN_STATUSES).nullable().default(null),
      generatedAt: timestampSchema,
    })
    .nullable()
    .default(null),
  /** Repository-level AI summary (ai_enrichment); null for scans before it existed or still running. */
  aiSummary: scanAiSummarySchema.nullable().default(null),
  /** Files that read flags with unresolved (dynamic) keys; capped. */
  dynamicReferenceFiles: z.array(z.string().max(500)).max(1000).default([]),
  /** Flag SDKs found in dependency manifests at the scanned commit. */
  sdkDependencies: z
    .array(z.object({ provider: z.string().max(40), packageName: z.string().max(200), version: z.string().max(50).nullable(), manifest: z.string().max(500) }))
    .max(50)
    .default([]),
  cancelRequested: z.boolean().default(false),
  cancelRequestedBy: z.string().min(1).nullable().default(null),
  /** Exclusive processing lease held by one worker. */
  lease: z.object({ owner: z.string().min(1).max(100), expiresAt: timestampSchema }).nullable().default(null),
  checkpoint: scanCheckpointSchema.nullable().default(null),
});
export type Scan = z.output<typeof scanSchema>;

export const startScanInputSchema = z.object({
  repositoryId: docIdSchema,
  branch: branchSchema.optional(),
  /** Client-generated key; repeated submissions return the same scan. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
});
export type StartScanInput = z.input<typeof startScanInputSchema>;
