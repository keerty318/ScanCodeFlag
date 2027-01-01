import { z } from "zod";
import { branchSchema, docIdSchema, nullableTimestampSchema, orgOwnedSchema, type TransitionMap } from "@/domain/models/common";
import { flagKeySchema } from "@/domain/models/feature-flag";

/**
 * organizations/{organizationId}/patches/{patchId} — a generated cleanup patch.
 * Server-written only. The new file contents aren't stored anywhere: `artifact`
 * holds the SHA-256 fingerprint of the change set (path "" since contents are
 * no longer kept in Cloud Storage), and approval / pull requests rebuild the
 * contents from `baseCommitSha` and must reproduce it exactly.
 *
 *   blocked       – safety gates failed; nothing was generated
 *   needs_review  – generated, but some files were skipped or validation failed
 *   ready         – every selected file transformed and validated; awaiting approval
 *   approved      – a person approved the diff (opening a PR is a separate, later step)
 *   rejected      – a person rejected the diff
 *   superseded    – a newer patch for the same finding replaced it
 *   stale         – the repository changed after the patch was generated; it can't be applied
 *
 * `kind` "flag" patches remove a feature flag; "code" patches delete unused
 * code found by static analysis (codeFindingIds), and have no flag.
 */
export const PATCH_STATUSES = ["blocked", "needs_review", "ready", "approved", "rejected", "superseded", "stale"] as const;
export const PATCH_KINDS = ["flag", "code"] as const;
export type PatchKind = (typeof PATCH_KINDS)[number];
export type PatchStatus = (typeof PATCH_STATUSES)[number];

export const PATCH_TRANSITIONS: TransitionMap<PatchStatus> = {
  blocked: ["superseded", "rejected"],
  needs_review: ["rejected", "superseded", "stale"],
  ready: ["approved", "rejected", "superseded", "stale"],
  approved: ["rejected", "superseded", "stale"],
  rejected: ["superseded"],
  superseded: [],
  stale: ["superseded", "rejected"],
};

const issueSchema = z.object({ code: z.string().max(60), message: z.string().max(500), line: z.number().int().min(0).optional() });

export const patchFileSchema = z.object({
  path: z.string().min(1).max(500),
  language: z.string().max(20),
  /** deleted = the whole file is removed (code cleanups only). */
  status: z.enum(["changed", "unchanged", "skipped", "deleted"]),
  issues: z.array(issueSchema).max(20).default([]),
  transformations: z.array(z.object({ rule: z.string().max(60), line: z.number().int().min(0), description: z.string().max(300) })).max(100).default([]),
  removedImports: z.array(z.string().max(200)).max(50).default([]),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  originalSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  updatedSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});
export type PatchFile = z.output<typeof patchFileSchema>;

export const MAX_STORED_DIFF_CHARS = 200_000;

export const patchSchema = orgOwnedSchema.extend({
  kind: z.enum(PATCH_KINDS).default("flag"),
  /** Flag patches: the finding. Code patches: the first code finding (see codeFindingIds). */
  findingId: docIdSchema,
  /** null for code patches. */
  flagId: docIdSchema.nullable(),
  flagKey: flagKeySchema.nullable(),
  /** Code patches: the accepted code findings this patch removes. */
  codeFindingIds: z.array(docIdSchema).max(50).default([]),
  /** Short human title (code patches), e.g. "Remove 3 unused imports in src/money.ts". */
  title: z.string().max(200).nullable().default(null),
  /** Code patches: every deletion, with its exact lines, for review. */
  deletions: z
    .array(z.object({ findingId: docIdSchema, path: z.string().max(500), startLine: z.number().int().min(1), endLine: z.number().int().min(1), description: z.string().max(300) }))
    .max(200)
    .default([]),
  repositoryId: docIdSchema,
  branch: branchSchema,
  status: z.enum(PATCH_STATUSES),
  /** The value production serves; the code path for it was kept. */
  keptValue: z.boolean().nullable(),
  blockers: z.array(issueSchema).max(20).default([]),
  candidateFiles: z.array(z.string().max(500)).max(100).default([]),
  /** Files the requester approved for modification. Nothing else is read or changed. */
  approvedFiles: z.array(z.string().max(500)).max(100).default([]),
  files: z.array(patchFileSchema).max(100).default([]),
  summary: z.object({ filesChanged: z.number().int().min(0), filesSkipped: z.number().int().min(0), additions: z.number().int().min(0), deletions: z.number().int().min(0), transformations: z.number().int().min(0) }),
  validation: z.object({
    passed: z.boolean(),
    checks: z.array(z.object({ code: z.string().max(40), path: z.string().max(500), passed: z.boolean(), message: z.string().max(500) })).max(1000),
    /** Checks that were deliberately not run, and why (reported, never counted as passed). */
    skipped: z.array(z.object({ code: z.string().max(40), reason: z.string().max(300) })).max(20).default([]),
  }),
  /** Non-blocking notices for the reviewer (e.g. the branch moved since the scan). */
  warnings: z.array(issueSchema).max(20).default([]),
  /** Commit the files were read from; the PR branch is created from the branch head and re-verified. */
  baseCommitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  /** Commit the finding's scan read. */
  scanCommitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  /** Unified diff for review (truncated for very large patches; the artifact is complete). */
  diff: z.string().max(MAX_STORED_DIFF_CHARS),
  diffTruncated: z.boolean().default(false),
  artifact: z.object({ path: z.string().max(300), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(0) }).nullable(),
  engineVersion: z.string().max(40),
  /** The finding's analysis this patch was based on. */
  findingScanId: docIdSchema.nullable(),
  generatedBy: z.string().min(1),
  approvedBy: z.string().min(1).nullable().default(null),
  approvedAt: nullableTimestampSchema,
  rejectedBy: z.string().min(1).nullable().default(null),
  rejectedAt: nullableTimestampSchema,
  rejectionReason: z.string().max(500).nullable().default(null),
});
export type Patch = z.output<typeof patchSchema>;

export const generatePatchInputSchema = z.object({
  findingId: docIdSchema,
  /** Files to modify; omitted = all candidate files. Must be a subset of the candidates. */
  files: z.array(z.string().min(1).max(500)).min(1).max(100).optional(),
});

export const approvePatchInputSchema = z.object({
  /** The requester confirms they reviewed the diff. */
  reviewedDiff: z.literal(true, { error: "Confirm that you reviewed the diff." }),
  note: z.string().trim().max(500).optional(),
});

export const rejectPatchInputSchema = z.object({
  reason: z.string().trim().min(3, "Give a short reason.").max(500),
});
