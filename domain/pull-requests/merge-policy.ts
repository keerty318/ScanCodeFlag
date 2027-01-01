import type {
  MergeMethod,
  ProviderCommitChecks,
  ProviderPullRequest,
} from "@/domain/integrations/repository-provider";

/**
 * Whether ScanCodeFlag may merge a cleanup pull request right now. Pure: the
 * inputs are what GitHub reports (fetched just before), the stored record and
 * the organization's merge policy. GitHub still enforces branch protection,
 * required reviews and signed commits on the merge itself; this never bypasses
 * them, it only refuses earlier and explains why.
 */

export interface MergePolicy {
  requirePassingChecks: boolean;
  requiredCheckNames: string[];
  allowMergeWithoutChecks: boolean;
}

export interface MergeBlocker {
  code: string;
  message: string;
  /** Trying again later may succeed without any change (e.g. GitHub still computing mergeability). */
  transient?: boolean;
}

export interface MergeAssessmentInput {
  kind: "flag" | "code";
  /** What ScanCodeFlag recorded when it opened the PR. */
  record: {
    baseBranch: string;
    headBranch: string;
    headCommitSha: string | null;
    decision: string | null;
  };
  remote: ProviderPullRequest;
  /** Code cleanups: the analysed commit, and where the target branch points now. */
  analysedCommit: string | null;
  targetHead: string | null;
  /** null = the provider couldn't report checks. */
  checks: ProviderCommitChecks | null;
  policy: MergePolicy;
  /** App installation permissions (undefined = not reported). */
  permissions?: Record<string, string>;
  /** Merge methods the repository allows (undefined = not reported). */
  allowedMethods?: MergeMethod[];
}

export interface MergeAssessment {
  ready: boolean;
  blockers: MergeBlocker[];
  /** No CI check reported anything for the head commit. */
  noChecks: boolean;
  /** The person must explicitly acknowledge merging without CI checks. */
  requiresNoChecksAck: boolean;
}

const NOT_MERGEABLE: Record<string, string> = {
  blocked:
    "GitHub's branch protection blocks the merge: required reviews or required status checks aren't satisfied yet.",
  behind:
    "The cleanup branch is behind the target branch, and branch protection requires it to be up to date.",
  dirty:
    "The pull request has merge conflicts with the target branch. Rescan and regenerate the cleanup.",
  unstable: "Some status checks are failing on GitHub.",
  draft: "The pull request is a draft. Mark it ready for review on GitHub first.",
};

export function assessMerge(input: MergeAssessmentInput): MergeAssessment {
  const { record, remote, checks, policy } = input;
  const blockers: MergeBlocker[] = [];
  const block = (code: string, message: string, transient = false) =>
    blockers.push({ code, message, ...(transient ? { transient } : {}) });

  if (record.decision === "declined")
    block("DECLINED", "This cleanup was declined, so ScanCodeFlag won't merge it.");
  if (remote.state === "closed")
    block("PR_CLOSED", "The pull request is closed on GitHub. Reopen it there first.");
  if (remote.baseBranch !== record.baseBranch)
    block(
      "BASE_CHANGED",
      `The pull request now targets ${remote.baseBranch}, not ${record.baseBranch}. Review it on GitHub.`,
    );
  if (remote.headBranch !== record.headBranch)
    block("HEAD_BRANCH_CHANGED", "The pull request's head branch changed. Review it on GitHub.");
  if (!record.headCommitSha || !/^[0-9a-f]{40}$/.test(record.headCommitSha))
    block(
      "HEAD_NOT_RECORDED",
      "The reviewed commit isn't recorded, so the merge can't be pinned to it.",
    );
  else if (!remote.headSha)
    block("HEAD_UNKNOWN", "GitHub didn't report the head commit, so it can't be verified.", true);
  else if (remote.headSha !== record.headCommitSha) {
    block(
      "HEAD_MODIFIED",
      `New commits were pushed to ${record.headBranch} after review (now ${remote.headSha.slice(0, 7)}, reviewed ${record.headCommitSha.slice(0, 7)}). ScanCodeFlag only merges the reviewed commit.`,
    );
  }
  if (
    input.kind === "code" &&
    input.analysedCommit &&
    input.targetHead &&
    input.targetHead !== input.analysedCommit
  ) {
    block(
      "TARGET_MOVED",
      `${record.baseBranch} has new commits since the analysis (now ${input.targetHead.slice(0, 7)}, analysed ${input.analysedCommit.slice(0, 7)}). New code could use what this cleanup deletes: rescan and review a new proposal.`,
    );
  }
  if (remote.draft) block("DRAFT", NOT_MERGEABLE.draft!);
  if (remote.state === "open") {
    if (
      remote.mergeable === null ||
      !remote.mergeableState ||
      remote.mergeableState === "unknown"
    ) {
      block(
        "MERGEABILITY_UNKNOWN",
        "GitHub is still checking whether the pull request can be merged. Try again in a moment.",
        true,
      );
    } else if (
      remote.mergeable === false ||
      (remote.mergeableState !== "clean" && remote.mergeableState !== "has_hooks")
    ) {
      // "unstable" = non-required checks failing: only a blocker when the policy requires passing checks.
      if (remote.mergeableState !== "unstable" || policy.requirePassingChecks) {
        block(
          `NOT_MERGEABLE_${remote.mergeableState.toUpperCase()}`.slice(0, 60),
          NOT_MERGEABLE[remote.mergeableState] ??
            `GitHub reports the pull request isn't mergeable (${remote.mergeableState}).`,
        );
      }
    }
  }
  if (input.permissions && input.permissions.contents !== "write") {
    block(
      "APP_PERMISSION_MISSING",
      "The GitHub App needs the Contents: Read and write permission to merge. Update the App's permissions and accept them on the installation.",
    );
  }
  if (input.allowedMethods && input.allowedMethods.length === 0)
    block("NO_MERGE_METHOD", "The repository doesn't allow any merge method for pull requests.");

  const noChecks = !checks || checks.state === "none";
  if (checks && policy.requirePassingChecks) {
    if (checks.failed > 0)
      block(
        "CHECKS_FAILING",
        `${checks.failed} CI check(s) failed on the head commit. Fix them (or change the merge policy) before merging.`,
      );
    if (checks.pending > 0)
      block(
        "CHECKS_PENDING",
        `${checks.pending} CI check(s) are still running. Wait for them to finish.`,
        true,
      );
  }
  for (const name of policy.requiredCheckNames) {
    const status = checks?.byName?.[name] ?? checks?.runs.find((r) => r.name === name)?.status;
    if (!status)
      block(
        "REQUIRED_CHECK_MISSING",
        `The required check "${name}" hasn't reported for the head commit.`,
      );
    else if (status !== "passed")
      block(
        "REQUIRED_CHECK_NOT_PASSED",
        `The required check "${name}" is ${status}.`,
        status === "pending",
      );
  }
  if (noChecks && !policy.allowMergeWithoutChecks)
    block(
      "NO_CHECKS",
      "No CI checks ran for this pull request, and the merge policy requires them.",
    );

  return {
    ready: blockers.length === 0,
    blockers,
    noChecks,
    requiresNoChecksAck: noChecks && policy.allowMergeWithoutChecks && input.kind === "code",
  };
}

/** The repository's configured method: the preferred one when allowed, otherwise the first allowed (squash, merge, rebase). */
export function chooseMergeMethod(
  preferred: MergeMethod | undefined,
  allowed: MergeMethod[] | undefined,
): MergeMethod | null {
  const order: MergeMethod[] = ["squash", "merge", "rebase"];
  if (!allowed) return preferred ?? "squash";
  if (preferred && allowed.includes(preferred)) return preferred;
  return order.find((m) => allowed.includes(m)) ?? null;
}
