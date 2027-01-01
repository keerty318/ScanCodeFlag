import { z } from "zod";
import {
  branchSchema,
  docIdSchema,
  environmentSchema,
  nullableTimestampSchema,
  orgOwnedSchema,
  riskSchema,
  scoreSchema,
  timestampSchema,
  type TransitionMap,
} from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS, flagKeySchema } from "@/domain/models/feature-flag";

/** What the deterministic analysis found. */
export const FINDING_TYPES = [
  "stale_flag",
  "unused_flag",
  "fully_rolled_out",
  "dead_branch",
  "orphaned_reference",
  "missing_definition",
  "missing_owner",
] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

/** Recommended action class for the finding. */
export const FINDING_CLASSIFICATIONS = [
  "safe_to_remove",
  "review_required",
  "keep",
  "false_positive",
] as const;
export type FindingClassification = (typeof FINDING_CLASSIFICATIONS)[number];

/**
 * FlagGuard's recommendation vocabulary. It is a view of the stored
 * `classification`, not a separate field, so the two can never disagree.
 */
export const RECOMMENDATIONS = ["KEEP", "REVIEW", "CLEANUP"] as const;
export type Recommendation = (typeof RECOMMENDATIONS)[number];

const RECOMMENDATION_BY_CLASSIFICATION: Record<FindingClassification, Recommendation> = {
  safe_to_remove: "CLEANUP",
  review_required: "REVIEW",
  keep: "KEEP",
  // A confirmed false positive isn't a stale flag: nothing to clean up.
  false_positive: "KEEP",
};

export function recommendationFor(classification: FindingClassification): Recommendation {
  return RECOMMENDATION_BY_CLASSIFICATION[classification];
}

/**
 * Human triage workflow (CLAUDE.md). Analysis never changes these except to
 * reopen resolved findings and expired snoozes on a re-scan.
 *   reviewed – someone looked at it; no decision yet
 *   ignored  – intentionally kept (reason required)
 *   snoozed  – hidden until `snoozedUntil`
 *   approved / rejected – cleanup decision (cleanup.approve permission)
 *   resolved – the flag was cleaned up
 */
export const FINDING_STATUSES = ["open", "reviewed", "ignored", "snoozed", "approved", "rejected", "resolved"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_STATUS_LABELS: Record<FindingStatus, string> = {
  open: "Open",
  reviewed: "Reviewed",
  ignored: "Ignored",
  snoozed: "Snoozed",
  approved: "Cleanup approved",
  rejected: "Cleanup rejected",
  resolved: "Resolved",
};

/** Triage workflow. Findings are server-written only (every change is audited). */
export const FINDING_TRANSITIONS: TransitionMap<FindingStatus> = {
  open: ["reviewed", "ignored", "snoozed", "approved", "rejected", "resolved"],
  reviewed: ["open", "ignored", "snoozed", "approved", "rejected", "resolved"],
  ignored: ["open"],
  snoozed: ["open", "reviewed", "ignored", "approved", "rejected"],
  approved: ["open", "rejected", "resolved"],
  rejected: ["open", "reviewed", "approved"],
  resolved: ["open"],
};

/** Deterministic health analysis fields (domain/analysis). AI never writes these. */
export { HEALTH_CLASSIFICATIONS };
export const RECOMMENDED_ACTIONS = [
  "keep",
  "monitor",
  "collect_more_data",
  "review_and_remove",
  "remove_flag_and_dead_code",
  "remove_from_provider",
  "investigate_risk",
] as const;

export const scoreComponentSchema = z.object({
  score: z.number().min(0).max(100),
  weight: z.number().min(0).max(1),
  contribution: z.number().min(0).max(100),
  available: z.boolean(),
});

export const evidenceSchema = z.object({
  filePath: z.string().min(1).max(500),
  line: z.number().int().min(1),
  snippet: z.string().max(500).nullable().default(null),
});
export type Evidence = z.infer<typeof evidenceSchema>;

/** One place the flag is referenced in code (from the detection engine). */
export const sourceReferenceSchema = z.object({
  filePath: z.string().min(1).max(500),
  line: z.number().int().min(1),
  column: z.number().int().min(1).default(1),
  snippet: z.string().max(300),
  language: z.string().max(20),
  detectionMethod: z.string().max(100),
  negated: z.boolean().default(false),
  conditional: z.boolean().default(false),
  /** Reference is in a test file (test evidence, not production usage). */
  inTest: z.boolean().default(false),
});
export type SourceReference = z.output<typeof sourceReferenceSchema>;
export const MAX_FINDING_REFERENCES = 50;

/** Evidence the deterministic engine cited (all kinds, not only code). */
export const evidenceItemSchema = z.object({
  kind: z.enum(["code", "usage", "repository", "config", "process"]),
  label: z.string().max(300),
  value: z.union([z.string().max(300), z.number(), z.boolean(), z.null()]),
});
export type EvidenceItem = z.output<typeof evidenceItemSchema>;

export const environmentUsageSchema = z.object({
  name: z.string().max(64),
  evaluations: z.number().int().min(0),
  enabledEvaluations: z.number().int().min(0),
  lastEvaluatedAt: nullableTimestampSchema,
});

/** Usage within the analysis window; null on the finding = no usage data imported. */
export const usageSummarySchema = z.object({
  windowDays: z.number().int().min(0),
  evaluationCount: z.number().int().min(0),
  enabledEvaluations: z.number().int().min(0),
  lastEvaluatedAt: nullableTimestampSchema,
  environments: z.array(environmentUsageSchema).max(50),
});
export type UsageSummary = z.output<typeof usageSummarySchema>;

/** A human override of the deterministic classification. The original stays in healthClassification. */
export const classificationOverrideSchema = z.object({
  classification: z.enum(HEALTH_CLASSIFICATIONS),
  reason: z.string().min(1).max(500),
  by: z.string().min(1),
  at: timestampSchema,
});

/**
 * Advisory AI analysis stored with provider metadata. Never used for
 * classification, scoring, safety checks or approvals.
 */
export const aiAnalysisSchema = z.object({
  status: z.enum(["succeeded", "failed"]),
  classification: z.enum(HEALTH_CLASSIFICATIONS).nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  riskLevel: riskSchema.nullable(),
  reasoning: z.string().max(2000).nullable(),
  recommendedAction: z.enum(RECOMMENDED_ACTIONS).nullable(),
  requiresManualReview: z.boolean().nullable(),
  potentialRisks: z.array(z.string().max(300)).max(10).default([]),
  /** Whether the AI's classification matched the deterministic one. */
  agreesWithDeterministic: z.boolean().nullable(),
  /** Disagreements, recorded as advisory notes. */
  advisories: z.array(z.string().max(500)).max(10).default([]),
  error: z.object({ kind: z.string().max(40), message: z.string().max(300) }).nullable(),
  provider: z.string().max(60),
  model: z.string().max(100),
  promptVersion: z.string().max(40),
  attempts: z.number().int().min(0).max(10),
  latencyMs: z.number().int().min(0),
  inputTokens: z.number().int().min(0).nullable(),
  outputTokens: z.number().int().min(0).nullable(),
  analyzedAt: timestampSchema,
});
export type AiAnalysis = z.output<typeof aiAnalysisSchema>;

export const CLEANUP_DECISIONS = ["approved", "rejected"] as const;
export const cleanupDecisionSchema = z.object({
  decision: z.enum(CLEANUP_DECISIONS),
  reason: z.string().max(500).nullable(),
  by: z.string().min(1),
  at: timestampSchema,
});

/** organizations/{organizationId}/findings/{findingId} — id is deterministic (see findingId). */
export const findingSchema = orgOwnedSchema.extend({
  flagId: docIdSchema,
  flagKey: flagKeySchema,
  repositoryId: docIdSchema,
  branch: branchSchema,
  environment: environmentSchema.nullable().default(null),
  scanId: docIdSchema.nullable().default(null),
  type: z.enum(FINDING_TYPES),
  classification: z.enum(FINDING_CLASSIFICATIONS),
  risk: riskSchema,
  score: scoreSchema,
  status: z.enum(FINDING_STATUSES),
  /** Deterministic explanation; the source of truth. */
  explanation: z.string().max(4000),
  healthClassification: z.enum(HEALTH_CLASSIFICATIONS).default("unknown"),
  confidence: z.number().min(0).max(1).default(0),
  reasonCodes: z.array(z.string().max(60)).max(40).default([]),
  recommendedAction: z.enum(RECOMMENDED_ACTIONS).default("collect_more_data"),
  automaticCleanupSafe: z.boolean().default(false),
  requiresManualReview: z.boolean().default(true),
  scoreBreakdown: z.record(z.string(), scoreComponentSchema).default({}),
  /** Optional AI enrichment layered on top of the deterministic result. */
  aiSummary: z.string().max(4000).nullable().default(null),
  evidence: z.array(evidenceSchema).max(50).default([]),
  lastUsageDate: nullableTimestampSchema,
  /** Analysis detail (written by scans). */
  sourceReferences: z.array(sourceReferenceSchema).max(MAX_FINDING_REFERENCES).default([]),
  referenceCount: z.number().int().min(0).default(0),
  languages: z.array(z.string().max(20)).max(20).default([]),
  detectionMethods: z.array(z.string().max(100)).max(20).default([]),
  environments: z.array(environmentSchema).max(50).default([]),
  usageSummary: usageSummarySchema.nullable().default(null),
  evidenceItems: z.array(evidenceItemSchema).max(60).default([]),
  safetyBlockers: z.array(z.string().max(60)).max(20).default([]),
  permanentState: z.enum(["enabled", "disabled"]).nullable().default(null),
  lastDetectedAt: nullableTimestampSchema,
  aiAnalysis: aiAnalysisSchema.nullable().default(null),
  /** Triage (written by FindingService only). */
  assigneeUid: z.string().min(1).nullable().default(null),
  statusChangedBy: z.string().min(1).nullable().default(null),
  statusChangedAt: nullableTimestampSchema,
  statusReason: z.string().max(500).nullable().default(null),
  snoozedUntil: nullableTimestampSchema,
  classificationOverride: classificationOverrideSchema.nullable().default(null),
  cleanupDecision: cleanupDecisionSchema.nullable().default(null),
});
export type Finding = z.output<typeof findingSchema>;

export const MAX_SNOOZE_DAYS = 365;
const reasonSchema = z.string().trim().min(3, "Give a short reason.").max(500);
const noteSchema = z.string().trim().max(500).optional();

/** One triage action on a finding (Server Action / service input). */
export const findingActionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("review"), note: noteSchema }),
  z.object({ action: z.literal("ignore"), reason: reasonSchema }),
  z.object({ action: z.literal("snooze"), until: z.coerce.date(), note: noteSchema }),
  z.object({ action: z.literal("reopen"), note: noteSchema }),
  z.object({ action: z.literal("approve_cleanup"), note: noteSchema }),
  z.object({ action: z.literal("reject_cleanup"), reason: reasonSchema }),
]);
export type FindingActionInput = z.input<typeof findingActionInputSchema>;
export type FindingAction = FindingActionInput["action"];

export const overrideClassificationInputSchema = z.object({
  /** null restores the deterministic classification. */
  classification: z.enum(HEALTH_CLASSIFICATIONS).nullable(),
  reason: reasonSchema,
});
export type OverrideClassificationInput = z.input<typeof overrideClassificationInputSchema>;

type HealthClassificationValue = (typeof HEALTH_CLASSIFICATIONS)[number];

/** Classifications for which cleanup can be approved. */
export const CLEANUP_ELIGIBLE: readonly HealthClassificationValue[] = ["possibly_stale", "abandoned", "unused"];

/** The classification people see: a human override wins over the deterministic result. */
export function effectiveClassification(f: {
  healthClassification: HealthClassificationValue;
  classificationOverride: { classification: HealthClassificationValue } | null;
}): HealthClassificationValue {
  return f.classificationOverride?.classification ?? f.healthClassification;
}

/** Detector output (produced by the scanner in a later phase). */
export const findingDraftSchema = z.object({
  flagKey: flagKeySchema,
  repositoryId: docIdSchema,
  branch: branchSchema,
  environment: environmentSchema.nullable().default(null),
  scanId: docIdSchema.nullable().default(null),
  type: z.enum(FINDING_TYPES),
  classification: z.enum(FINDING_CLASSIFICATIONS),
  risk: riskSchema,
  score: scoreSchema,
  explanation: z.string().min(1).max(4000),
  evidence: z.array(evidenceSchema).max(50).default([]),
  lastUsageDate: z.date().nullable().default(null),
  healthClassification: z.enum(HEALTH_CLASSIFICATIONS).default("unknown"),
  confidence: z.number().min(0).max(1).default(0),
  reasonCodes: z.array(z.string().max(60)).max(40).default([]),
  recommendedAction: z.enum(RECOMMENDED_ACTIONS).default("collect_more_data"),
  automaticCleanupSafe: z.boolean().default(false),
  requiresManualReview: z.boolean().default(true),
  scoreBreakdown: z.record(z.string(), scoreComponentSchema).default({}),
  sourceReferences: z.array(sourceReferenceSchema).max(MAX_FINDING_REFERENCES).default([]),
  referenceCount: z.number().int().min(0).default(0),
  languages: z.array(z.string().max(20)).max(20).default([]),
  detectionMethods: z.array(z.string().max(100)).max(20).default([]),
  environments: z.array(environmentSchema).max(50).default([]),
  usageSummary: z
    .object({
      windowDays: z.number().int().min(0),
      evaluationCount: z.number().int().min(0),
      enabledEvaluations: z.number().int().min(0),
      lastEvaluatedAt: z.date().nullable(),
      environments: z
        .array(
          z.object({
            name: z.string().max(64),
            evaluations: z.number().int().min(0),
            enabledEvaluations: z.number().int().min(0),
            lastEvaluatedAt: z.date().nullable(),
          }),
        )
        .max(50),
    })
    .nullable()
    .default(null),
  evidenceItems: z.array(evidenceItemSchema).max(60).default([]),
  safetyBlockers: z.array(z.string().max(60)).max(20).default([]),
  permanentState: z.enum(["enabled", "disabled"]).nullable().default(null),
  lastDetectedAt: z.date().nullable().default(null),
  /** Advisory AI text for this scan; never affects the fields above. */
  aiSummary: z.string().max(4000).nullable().default(null),
  aiAnalysis: aiAnalysisSchema.nullable().default(null),
});
export type FindingDraft = z.input<typeof findingDraftSchema>;
