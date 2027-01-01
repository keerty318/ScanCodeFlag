import { z } from "zod";
import { CLEANUP_ACTIONS, CODE_FINDING_KINDS } from "@/domain/code-analysis/kinds";
import { USAGE_STATUSES } from "@/domain/code-analysis/status";
import { branchSchema, docIdSchema, nullableTimestampSchema, orgOwnedSchema, timestampSchema, type TransitionMap } from "@/domain/models/common";

/**
 * organizations/{organizationId}/codeFindings/{codeFindingId}: unused or
 * unreachable code found by a scan's static analysis. Server-written only
 * (scan worker and CodeCleanupService); members can read.
 *
 *   open      – awaiting review
 *   accepted  – part of an accepted cleanup (a pull request is being created or is open)
 *   rejected  – a person rejected the cleanup; nothing in the repository changed
 *   resolved  – the cleanup PR was merged on GitHub, or a later scan no longer finds it
 *
 * The id is derived from (repository, branch, kind, file, symbol), so a new
 * scan updates the same finding instead of duplicating it.
 */
export const CODE_FINDING_STATUSES = ["open", "accepted", "rejected", "resolved"] as const;
export type CodeFindingStatus = (typeof CODE_FINDING_STATUSES)[number];

export const CODE_FINDING_TRANSITIONS: TransitionMap<CodeFindingStatus> = {
  open: ["accepted", "rejected", "resolved"],
  accepted: ["open", "rejected", "resolved"],
  rejected: ["open", "resolved"],
  resolved: ["open"],
};

export const CODE_FINDING_KIND_LABELS: Record<(typeof CODE_FINDING_KINDS)[number], string> = {
  unused_import: "Unused import",
  unused_declaration: "Unused function or constant",
  unused_export: "Export nobody imports",
  unused_file: "Unused file",
  unreachable_code: "Unreachable code",
  duplicate_definition: "Duplicate definition",
};

export const CLEANUP_ACTION_LABELS: Record<(typeof CLEANUP_ACTIONS)[number], string> = {
  remove_import: "Remove the import",
  remove_declaration: "Delete the declaration",
  delete_file: "Delete the file",
  remove_unreachable: "Delete the unreachable code",
  review_only: "Review only (no automatic change)",
};

const shortText = (max: number) => z.string().max(max);

export const AI_RECOMMENDATIONS = ["keep", "investigate", "propose_deletion"] as const;

/** Advisory AI explanation of a code finding. It never changes what may be deleted. */
export const codeAiSummarySchema = z.object({
  status: z.enum(["succeeded", "failed"]),
  summary: shortText(800).nullable(),
  whatItDoes: shortText(500).nullable().default(null),
  whySuspected: shortText(600).nullable().default(null),
  checked: z.array(shortText(200)).max(8).default([]),
  risks: z.array(shortText(200)).max(6).default([]),
  additionalChecks: z.array(shortText(200)).max(6).default([]),
  /** Capped by the deterministic result: never "propose_deletion" for a review-only finding. */
  recommendation: z.enum(AI_RECOMMENDATIONS).nullable().default(null),
  error: shortText(300).nullable(),
  provider: shortText(60),
  model: shortText(100),
  /** Reported by the provider (null when it doesn't report usage); counts toward the per-scan token budget. */
  inputTokens: z.number().int().min(0).nullable().default(null),
  outputTokens: z.number().int().min(0).nullable().default(null),
  generatedAt: timestampSchema,
});
export type CodeAiSummary = z.output<typeof codeAiSummarySchema>;

export const codeFindingSchema = orgOwnedSchema.extend({
  repositoryId: docIdSchema,
  repositoryFullName: shortText(300),
  scanId: docIdSchema,
  branch: branchSchema,
  /** Commit the analysis read (every proposal is generated against it). */
  commitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable(),
  identity: shortText(800),
  kind: z.enum(CODE_FINDING_KINDS),
  filePath: z.string().min(1).max(500),
  symbol: shortText(200).nullable(),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  language: shortText(20),
  evidence: z.enum(["strong", "moderate", "weak"]),
  confidence: z.number().min(0).max(1),
  /** A deletion may be proposed. False = review only. */
  actionable: z.boolean(),
  proposedAction: z.enum(CLEANUP_ACTIONS),
  reviewOnlyReason: shortText(500).nullable(),
  reasons: z.array(z.object({ code: shortText(40), message: shortText(500) })).max(10),
  risks: z.array(shortText(300)).max(10),
  related: z.array(z.object({ path: shortText(500), line: z.number().int().nullable(), note: shortText(200) })).max(20),
  /** function / class / variable / type / interface / enum / default; null for files, imports and code blocks. */
  symbolKind: shortText(20).nullable().default(null),
  /** What the analysis checked before reporting it (shown to people and to the AI). */
  checked: z.array(shortText(300)).max(12).default([]),
  /** The analysis rule that produced it, e.g. "javascript.unused-import". */
  rule: shortText(80).default("javascript.unknown"),
  /** Explicit usage status (domain/code-analysis/status.ts). */
  usageStatus: z.enum(USAGE_STATUSES).default("potentially_unused"),
  isReferenced: z.enum(["true", "false", "unknown"]).default("false"),
  /**
   * false: unused on strong static evidence; null: no recognized use, but one can't be ruled out
   * (review only). Never inferred from missing runtime events. null on findings stored before it existed.
   */
  isUsed: z.literal(false).nullable().default(null),
  /** Recognized uses the analysis found (0 for unused kinds); null when not applicable or unknown. */
  referenceCount: z.number().int().min(0).nullable().default(null),
  /** Why this result may be incomplete. */
  limitations: z.array(shortText(400)).max(10).default([]),
  /** Deterministic risk of deleting it (low / medium / high). */
  deletionRisk: z.enum(["low", "medium", "high"]).default("high"),
  /** The code at the reported lines, credential-like values redacted. */
  snippet: shortText(2000),
  status: z.enum(CODE_FINDING_STATUSES),
  statusChangedBy: z.string().min(1).nullable().default(null),
  statusChangedAt: nullableTimestampSchema,
  rejectionReason: shortText(500).nullable().default(null),
  resolution: z.enum(["merged", "not_detected"]).nullable().default(null),
  aiSummary: codeAiSummarySchema.nullable().default(null),
  analysisVersion: shortText(40),
});
export type CodeFinding = z.output<typeof codeFindingSchema>;

export const proposeCleanupInputSchema = z.object({
  codeFindingIds: z.array(docIdSchema).min(1).max(50),
});

export const acceptCleanupInputSchema = z.object({
  patchId: docIdSchema,
  /** The person confirms they reviewed the before/after diff. */
  reviewedDiff: z.literal(true, { error: "Confirm that you reviewed the diff." }),
  draft: z.boolean().default(false),
});

export const rejectCleanupInputSchema = z.object({
  patchId: docIdSchema,
  reason: z.string().trim().max(500).optional(),
});

/** Reject one change of a multi-item proposal; the others get a new proposal to review. */
export const leaveOutCleanupItemInputSchema = z.object({
  patchId: docIdSchema,
  codeFindingId: docIdSchema,
  reason: z.string().trim().max(500).optional(),
});
