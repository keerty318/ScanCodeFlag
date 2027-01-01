import { z } from "zod";
import { branchSchema, docIdSchema, errorInfoSchema, nullableTimestampSchema, orgOwnedSchema, type TransitionMap } from "@/domain/models/common";
import { flagKeySchema } from "@/domain/models/feature-flag";

/**
 * Cleanup pull request lifecycle. A PR document is only ever created by an
 * explicit, recorded human approval of an already-approved patch; nothing
 * creates one automatically.
 *
 *   creating – approved by a person; branch / commit / PR being created
 *   open     – the PR is open on the provider
 *   merged   – merged on the provider (the finding is resolved)
 *   closed   – closed without merging
 *   failed   – a provider step failed; can be retried (resumes where it stopped)
 */
export const PULL_REQUEST_STATUSES = ["creating", "open", "merged", "closed", "failed"] as const;
export type PullRequestStatus = (typeof PULL_REQUEST_STATUSES)[number];

export const PULL_REQUEST_STATUS_LABELS: Record<PullRequestStatus, string> = {
  creating: "Creating",
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  failed: "Failed",
};

export const PULL_REQUEST_DECISIONS = ["accepted", "declined"] as const;
export type PullRequestDecision = (typeof PULL_REQUEST_DECISIONS)[number];

export const PULL_REQUEST_TRANSITIONS: TransitionMap<PullRequestStatus> = {
  creating: ["open", "failed"],
  failed: ["creating"],
  open: ["merged", "closed"],
  closed: ["open", "merged"],
  merged: [],
};

/** organizations/{organizationId}/pullRequests/{pullRequestId} — id derived from the patch (one PR per patch). */
export const pullRequestSchema = orgOwnedSchema.extend({
  repositoryId: docIdSchema,
  repositoryFullName: z.string().min(3).max(201),
  /** "flag": removes a feature flag; "code": deletes unused code (codeFindingIds). */
  kind: z.enum(["flag", "code"]).default("flag"),
  findingId: docIdSchema,
  patchId: docIdSchema,
  /** null for code cleanups. */
  flagId: docIdSchema.nullable(),
  flagKey: flagKeySchema.nullable(),
  codeFindingIds: z.array(docIdSchema).max(50).default([]),
  /** CI results GitHub reported for the PR head at the last sync (never run by ScanCodeFlag). */
  checks: z
    .object({
      state: z.enum(["success", "failure", "pending", "none"]),
      total: z.number().int().min(0),
      passed: z.number().int().min(0),
      failed: z.number().int().min(0),
      pending: z.number().int().min(0),
      runs: z.array(z.object({ name: z.string().max(200), status: z.enum(["passed", "failed", "pending", "skipped"]), url: z.string().max(500).nullable() })).max(20),
      sha: z.string().regex(/^[0-9a-f]{7,64}$/),
    })
    .nullable()
    .default(null),
  title: z.string().min(1).max(200),
  /** The PR body as sent to the provider. */
  description: z.string().max(65_000),
  baseBranch: branchSchema,
  headBranch: branchSchema,
  /** Provider steps completed (each is skipped on retry). */
  branchCreated: z.boolean().default(false),
  /** Base-branch commit the cleanup branch was created from; null for older records or a reused branch. */
  baseCommitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  headCommitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  filesChanged: z.array(z.string().max(500)).max(100).default([]),
  status: z.enum(PULL_REQUEST_STATUSES),
  /** Who explicitly approved creating the PR, and when. */
  requestedBy: z.string().min(1),
  approvedBy: z.string().min(1),
  approvedAt: nullableTimestampSchema,
  externalNumber: z.number().int().min(1).nullable().default(null),
  externalUrl: z.url().nullable().default(null),
  error: errorInfoSchema.nullable().default(null),
  attempts: z.number().int().min(0).max(20).default(0),
  mergedAt: nullableTimestampSchema,
  closedAt: nullableTimestampSchema,
  lastSyncedAt: nullableTimestampSchema,
  /** SHA-256 of the approved patch artifact the PR was built from; a changed patch can't be merged. */
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
  /** Head commit GitHub reported at the last sync (differs from headCommitSha if someone pushed). */
  remoteHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  /** GitHub's mergeable_state at the last sync (clean, blocked, behind, dirty, unstable, …). */
  mergeableState: z.string().max(40).nullable().default(null),
  /** Set only after GitHub confirms the merge. */
  mergeCommitSha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().default(null),
  /** The ScanCodeFlag review decision (separate from the GitHub state). */
  decision: z.enum(PULL_REQUEST_DECISIONS).nullable().default(null),
  decidedBy: z.string().min(1).nullable().default(null),
  decidedAt: nullableTimestampSchema,
  decisionReason: z.string().max(500).nullable().default(null),
  /** Last failed merge attempt (the PR stays open). */
  mergeError: errorInfoSchema.nullable().default(null),
  /** Scan whose analysis this cleanup came from (code cleanups). */
  scanId: docIdSchema.nullable().default(null),
  /** The committed change as GitHub reports it (compare API), per file and in total. */
  committedFiles: z
    .array(z.object({ path: z.string().max(500), status: z.enum(["added", "modified", "removed", "renamed", "other"]), additions: z.number().int().min(0), deletions: z.number().int().min(0) }))
    .max(100)
    .default([]),
  linesAdded: z.number().int().min(0).nullable().default(null),
  linesDeleted: z.number().int().min(0).nullable().default(null),
  /** Set while a merge request to GitHub is in flight (blocks duplicate merge attempts). */
  mergeStartedAt: nullableTimestampSchema,
  /** Who merged from ScanCodeFlag (null when merged on GitHub). */
  mergedBy: z.string().min(1).nullable().default(null),
  /** Merge method GitHub used, when merged from ScanCodeFlag. */
  mergeMethod: z.enum(["merge", "squash", "rebase"]).nullable().default(null),
  /** Last policy/check evaluation before a merge attempt. */
  mergeReadiness: z
    .object({
      ready: z.boolean(),
      blockers: z.array(z.object({ code: z.string().max(60), message: z.string().max(500) })).max(20),
      checkedAt: z.string().max(40),
    })
    .nullable()
    .default(null),
});
export type PullRequest = z.output<typeof pullRequestSchema>;

/** Explicit approval to create a PR from an approved patch. */
/** Explicit acceptance: merge the PR on GitHub (only if GitHub allows it). */
export const acceptPullRequestInputSchema = z.object({
  approve: z.literal(true, { error: "Explicitly confirm the merge." }),
  /** Typed confirmation: the flag key being removed (flag cleanups) or the target branch name (code cleanups). */
  confirmFlagKey: z.string().trim().min(1).max(200),
  /** Preferred method; the repository's allowed methods decide (see PullRequestService.accept). */
  mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
  /** Required when GitHub reports no CI checks and the policy allows merging without them. */
  acknowledgeNoChecks: z.boolean().default(false),
});
export type AcceptPullRequestInput = z.input<typeof acceptPullRequestInputSchema>;

/** Explicit decline: never merges; optionally closes the PR on GitHub. */
export const declinePullRequestInputSchema = z.object({
  confirm: z.literal(true, { error: "Explicitly confirm the decision." }),
  /** false leaves the PR open on GitHub for discussion. */
  closeOnGitHub: z.boolean(),
  reason: z.string().trim().min(3, "Give a short reason.").max(500),
});
export type DeclinePullRequestInput = z.input<typeof declinePullRequestInputSchema>;

export const createPullRequestInputSchema = z.object({
  patchId: docIdSchema,
  /** The requester confirms they approve creating a branch, a commit and a PR. */
  approve: z.literal(true, { error: "Explicitly approve creating the pull request." }),
  /** Typed confirmation: must equal the flag key being removed. */
  confirmFlagKey: z.string().trim().min(1).max(200),
  draft: z.boolean().default(false),
});
export type CreatePullRequestInput = z.input<typeof createPullRequestInputSchema>;
