import { z } from "zod";
import { collectionRef, docRef } from "@/domain/data/store";
import { orgCollectionPath } from "@/domain/data/collections";
import { HEALTH_CLASSIFICATIONS, RECOMMENDED_ACTIONS, aiAnalysisSchema } from "@/domain/models/finding";
import { docIdSchema, riskSchema, timestampSchema } from "@/domain/models/common";
import { assertSafeSegment } from "@/lib/firebase/shared/paths";
import type { FileSummary } from "@/domain/code-analysis/summary";
import { fnv1a } from "@/domain/data/ids";

export const CODE_PATHS_PER_CHUNK = 2000;
export const MAX_CODE_PATHS = 20_000;

/**
 * Per-flag working state for one scan, so every stage is resumable:
 *   organizations/{org}/scans/{scanId}/flagStates/{flagId}
 * detecting_flags → references, loading_usage_logs → usage,
 * computing_metrics → result, ai_enrichment → ai*, generating_findings reads all.
 * Server-only (Security Rules deny client access).
 */

export const MAX_STATE_REFERENCES = 1000;

export const stateReferenceSchema = z.object({
  sourceFile: z.string().min(1).max(500),
  lineNumber: z.number().int().min(1),
  column: z.number().int().min(1),
  codeSnippet: z.string().max(300),
  language: z.string().max(20),
  detectionMethod: z.string().max(100),
  negated: z.boolean(),
  conditionalKind: z.string().max(20),
  inTest: z.boolean().default(false),
  confidence: z.number().min(0).max(1),
});
export type StateReference = z.infer<typeof stateReferenceSchema>;

const evidenceItemSchema = z.object({
  kind: z.enum(["code", "usage", "repository", "config", "process"]),
  label: z.string().max(200),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  location: z.object({ sourceFile: z.string(), lineNumber: z.number().int() }).optional(),
});

/** Plain (unfrozen) copy of a HealthResult, as persisted between stages. */
export const healthSnapshotSchema = z.object({
  flagKey: z.string(),
  classification: z.enum(HEALTH_CLASSIFICATIONS),
  score: z.number().min(0).max(100),
  confidence: z.number().min(0).max(1),
  reasonCodes: z.array(z.string()),
  explanation: z.string(),
  recommendedAction: z.enum(RECOMMENDED_ACTIONS),
  riskLevel: riskSchema,
  evidence: z.array(evidenceItemSchema),
  automaticCleanupSafe: z.boolean(),
  requiresManualReview: z.boolean(),
  safetyBlockers: z.array(z.string()),
  breakdown: z.array(
    z.object({
      name: z.enum(["age", "inactivity", "permanentState", "lowUsage", "codeComplexity", "repositoryActivity"]),
      score: z.number(),
      weight: z.number(),
      contribution: z.number(),
      available: z.boolean(),
      detail: z.string(),
    }),
  ),
  permanentState: z.enum(["enabled", "disabled"]).nullable(),
});
export type HealthSnapshot = z.infer<typeof healthSnapshotSchema>;

export const MAX_STATE_DECLARATIONS = 50;
export const MAX_STATE_RELATIONS = 50;

export const stateDeclarationSchema = z.object({
  sourceFile: z.string().min(1).max(500),
  lineNumber: z.number().int().min(1),
  format: z.enum(["json", "yaml", "env", "properties"]),
  provider: z.string().max(40),
  defaultValue: z.boolean().nullable(),
  codeSnippet: z.string().max(300),
  inTest: z.boolean().default(false),
});
export type StateDeclaration = z.infer<typeof stateDeclarationSchema>;

export const stateRelationSchema = z.object({
  relatedKey: z.string().min(1).max(200),
  kind: z.enum(["same_condition"]),
  sourceFile: z.string().min(1).max(500),
  lineNumber: z.number().int().min(1),
});
export type StateRelation = z.infer<typeof stateRelationSchema>;

export const flagStateSchema = z.object({
  organizationId: docIdSchema,
  scanId: docIdSchema,
  flagId: docIdSchema,
  flagKey: z.string().min(1).max(200),
  references: z.array(stateReferenceSchema).max(MAX_STATE_REFERENCES).default([]),
  /** Where the flag is declared in configuration files (kept apart from code references). */
  declarations: z.array(stateDeclarationSchema).max(MAX_STATE_DECLARATIONS).default([]),
  /** Other flags read in the same condition as this one. */
  related: z.array(stateRelationSchema).max(MAX_STATE_RELATIONS).default([]),
  usage: z
    .object({
      windowDays: z.number().int().min(1),
      aggregates: z.array(
        z.object({ environment: z.string(), evaluations: z.number(), enabledEvaluations: z.number(), lastSeenAt: timestampSchema }),
      ),
    })
    .nullable()
    .default(null),
  result: healthSnapshotSchema.nullable().default(null),
  aiSummary: z.string().max(2000).nullable().default(null),
  aiAdvisories: z.array(z.string().max(500)).max(10).default([]),
  /** Stored advisory analysis (success or failure), with provider metadata. */
  aiAnalysis: aiAnalysisSchema.nullable().default(null),
  updatedAt: timestampSchema,
});
export type FlagState = z.output<typeof flagStateSchema>;

export function flagStatesCollection(organizationId: string, scanId: string) {
  return collectionRef(`${orgCollectionPath(organizationId, "scans")}/${assertSafeSegment(scanId, "scanId")}/flagStates`, flagStateSchema);
}

export function flagStateDoc(organizationId: string, scanId: string, flagId: string) {
  return docRef(flagStatesCollection(organizationId, scanId), assertSafeSegment(flagId, "flagId"));
}

/**
 * Unused-code analysis working data for one scan (server-only):
 *   organizations/{org}/scans/{scanId}/codeFiles/{fileId}  – per-file summary (detecting_flags)
 *   organizations/{org}/scans/{scanId}/codePaths/{chunk}   – code-relevant paths on the branch (fetching_repository)
 * generating_findings runs the cross-file pass over them; file contents are never stored.
 */
export const codeFileStateSchema = z.object({
  organizationId: z.string().min(1),
  scanId: z.string().min(1),
  path: z.string().min(1).max(500),
  summary: z.custom<FileSummary>((v) => typeof v === "object" && v !== null && "type" in v && "path" in v),
  updatedAt: timestampSchema,
});
export type CodeFileState = z.output<typeof codeFileStateSchema>;

export const codePathsChunkSchema = z.object({
  organizationId: z.string().min(1),
  scanId: z.string().min(1),
  index: z.number().int().min(0),
  paths: z.array(z.string().max(500)).max(CODE_PATHS_PER_CHUNK),
  truncated: z.boolean(),
  updatedAt: timestampSchema,
});

export function codeFilesCollection(organizationId: string, scanId: string) {
  return collectionRef(`${orgCollectionPath(organizationId, "scans")}/${assertSafeSegment(scanId, "scanId")}/codeFiles`, codeFileStateSchema);
}

export function codeFileDoc(organizationId: string, scanId: string, path: string) {
  return docRef(codeFilesCollection(organizationId, scanId), `f-${fnv1a(path)}${fnv1a(`${path}#`)}`);
}

export function codePathsCollection(organizationId: string, scanId: string) {
  return collectionRef(`${orgCollectionPath(organizationId, "scans")}/${assertSafeSegment(scanId, "scanId")}/codePaths`, codePathsChunkSchema);
}

/**
 * Per-file coverage of one scan (server-only), in chunks:
 *   organizations/{org}/scans/{scanId}/fileCoverage/listing-{n}   skipped files (fetching_repository)
 *   organizations/{org}/scans/{scanId}/fileCoverage/batch-{n}     analyzed / failed files (detecting_flags)
 */
export const COVERAGE_ENTRIES_PER_CHUNK = 2000;

export const fileCoverageChunkSchema = z.object({
  organizationId: z.string().min(1),
  scanId: z.string().min(1),
  kind: z.enum(["listing", "batch"]),
  index: z.number().int().min(0),
  entries: z
    .array(
      z.object({
        path: z.string().max(500),
        language: z.string().max(20),
        status: z.enum(["analyzed", "skipped", "failed"]),
        reason: z.string().max(40).nullable(),
        /** How deeply an analyzed file was analysed (absent on older scans). */
        depth: z.enum(["full", "file_level", "references", "flags_only"]).nullable().optional(),
      }),
    )
    .max(COVERAGE_ENTRIES_PER_CHUNK),
  /** Listing chunks: files discovered on the branch and whether the listing was incomplete. */
  discovered: z.number().int().min(0).nullable().default(null),
  listingTruncated: z.boolean().default(false),
  updatedAt: timestampSchema,
});
export type FileCoverageChunk = z.output<typeof fileCoverageChunkSchema>;

export function fileCoverageCollection(organizationId: string, scanId: string) {
  return collectionRef(`${orgCollectionPath(organizationId, "scans")}/${assertSafeSegment(scanId, "scanId")}/fileCoverage`, fileCoverageChunkSchema);
}
