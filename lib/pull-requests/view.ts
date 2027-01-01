import type { PullRequest, PullRequestStatus } from "@/domain/models/pull-request";

/** Serializable pull request row (ISO dates). */
export interface PullRequestView {
  id: string;
  title: string;
  kind: "flag" | "code";
  /** null for code cleanups. */
  flagKey: string | null;
  codeFindingIds: string[];
  /** CI results GitHub reported for the head commit (ScanCodeFlag never runs repository code). */
  checks: PullRequest["checks"];
  findingId: string;
  repositoryId: string;
  repositoryFullName: string;
  baseBranch: string;
  headBranch: string;
  headCommitSha: string | null;
  filesChanged: string[];
  status: PullRequestStatus;
  externalNumber: number | null;
  externalUrl: string | null;
  error: { code: string; message: string } | null;
  attempts: number;
  approvedBy: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  lastSyncedAt: string | null;
  /** ScanCodeFlag review decision and GitHub details (optional for older views). */
  decision?: "accepted" | "declined" | null;
  decidedBy?: string | null;
  decisionReason?: string | null;
  mergeCommitSha?: string | null;
  mergeableState?: string | null;
  remoteHeadSha?: string | null;
  mergeError?: { code: string; message: string } | null;
  /** Code cleanups: scan, analysed commit and the committed change as GitHub reports it. */
  scanId?: string | null;
  baseCommitSha?: string | null;
  committedFiles?: PullRequest["committedFiles"];
  linesAdded?: number | null;
  linesDeleted?: number | null;
  mergedBy?: string | null;
  mergeMethod?: PullRequest["mergeMethod"];
  mergeReadiness?: PullRequest["mergeReadiness"];
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toPullRequestView(id: string, p: PullRequest): PullRequestView {
  return {
    id,
    title: p.title,
    kind: p.kind,
    flagKey: p.flagKey,
    codeFindingIds: p.codeFindingIds,
    checks: p.checks,
    findingId: p.findingId,
    repositoryId: p.repositoryId,
    repositoryFullName: p.repositoryFullName,
    baseBranch: p.baseBranch,
    headBranch: p.headBranch,
    headCommitSha: p.headCommitSha,
    filesChanged: p.filesChanged,
    status: p.status,
    externalNumber: p.externalNumber,
    externalUrl: p.externalUrl,
    error: p.error,
    attempts: p.attempts,
    approvedBy: p.approvedBy,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    mergedAt: iso(p.mergedAt),
    closedAt: iso(p.closedAt),
    lastSyncedAt: iso(p.lastSyncedAt),
    decision: p.decision,
    decidedBy: p.decidedBy,
    decisionReason: p.decisionReason,
    mergeCommitSha: p.mergeCommitSha,
    mergeableState: p.mergeableState,
    remoteHeadSha: p.remoteHeadSha,
    mergeError: p.mergeError,
    scanId: p.scanId,
    baseCommitSha: p.baseCommitSha,
    committedFiles: p.committedFiles,
    linesAdded: p.linesAdded,
    linesDeleted: p.linesDeleted,
    mergedBy: p.mergedBy,
    mergeMethod: p.mergeMethod,
    mergeReadiness: p.mergeReadiness,
  };
}

/** GitHub's per-file patches as one unified diff for DiffViewer. */
export function toUnifiedDiff(files: readonly { path: string; patch: string | null }[]): string {
  return files
    .filter((f) => f.patch)
    .map((f) => `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n${f.patch}`)
    .join("\n");
}

/** https link to a commit on GitHub, from the pull request URL (null when unsafe or unknown). */
export function commitUrl(pullRequestUrl: string | null, sha: string | null): string | null {
  const base = safeExternalUrl(pullRequestUrl);
  if (!base || !sha || !/^[0-9a-f]{7,64}$/.test(sha)) return null;
  const m = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+$/.exec(base);
  return m ? `${m[1]}/commit/${sha}` : null;
}

/** Only https links are rendered (defence in depth for provider URLs). */
export function safeExternalUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
