import type { Patch } from "@/domain/models/patch";

/** One user-facing status for a code cleanup, from its proposal (patch) and pull request. Pure. */
export type CleanupStatus =
  | "proposed"
  | "needs_review"
  | "blocked"
  | "accepted"
  | "committed"
  | "pr_open"
  | "ready_to_merge"
  | "merge_blocked"
  | "merged"
  | "rejected"
  | "stale"
  | "failed"
  | "closed"
  | "superseded";

/** What the status derivation needs from a pull request record. */
export interface CleanupPullRequestState {
  status: string;
  decision?: string | null;
  headCommitSha?: string | null;
  mergeableState?: string | null;
  mergeError?: { code: string } | null;
  checks?: { state: string } | null;
}

/**
 * One user-facing status from the proposal and its pull request. "Merged" only
 * when the record says GitHub confirmed it; "ready to merge" only when GitHub's
 * last reported mergeability is clean and no check failed or is running.
 */
export function cleanupStatusOf(
  patch: Pick<Patch, "status">,
  pr: CleanupPullRequestState | null,
): CleanupStatus {
  if (patch.status === "stale") return "stale";
  if (patch.status === "superseded") return "superseded";
  if (pr) {
    if (pr.status === "merged") return "merged";
    if (pr.status === "open") {
      if (pr.decision === "declined") return "rejected";
      const checksBad = pr.checks?.state === "failure" || pr.checks?.state === "pending";
      if (
        pr.mergeError ||
        checksBad ||
        (pr.mergeableState && !["clean", "has_hooks", "unknown"].includes(pr.mergeableState))
      )
        return "merge_blocked";
      if (pr.mergeableState === "clean" || pr.mergeableState === "has_hooks")
        return "ready_to_merge";
      return "pr_open";
    }
    if (pr.status === "failed") return "failed";
    if (pr.status === "creating") return pr.headCommitSha ? "committed" : "accepted";
    if (pr.status === "closed") return patch.status === "rejected" ? "rejected" : "closed";
  }
  if (patch.status === "rejected") return "rejected";
  if (patch.status === "approved") return "accepted";
  if (patch.status === "blocked") return "blocked";
  if (patch.status === "needs_review") return "needs_review";
  return "proposed";
}
