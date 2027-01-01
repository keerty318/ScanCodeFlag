import { CLEANUP_ACTION_LABELS, CODE_FINDING_KIND_LABELS, type CodeFinding } from "@/domain/models/code-finding";
import type { Patch } from "@/domain/models/patch";
import type { PullRequest } from "@/domain/models/pull-request";
import { cleanupStatusOf, type CleanupStatus } from "@/domain/cleanup/status";
import { safeExternalUrl } from "@/lib/pull-requests/view";

/** Serializable views for the Code Cleanup pages (dates as ISO strings). */

export interface CodeFindingView {
  id: string;
  kind: CodeFinding["kind"];
  kindLabel: string;
  repositoryId: string;
  repositoryFullName: string;
  branch: string;
  commitSha: string | null;
  scanId: string;
  filePath: string;
  symbol: string | null;
  startLine: number;
  endLine: number;
  language: string;
  evidence: CodeFinding["evidence"];
  confidence: number;
  actionable: boolean;
  proposedAction: CodeFinding["proposedAction"];
  proposedActionLabel: string;
  reviewOnlyReason: string | null;
  reasons: { code: string; message: string }[];
  risks: string[];
  related: { path: string; line: number | null; note: string }[];
  snippet: string;
  status: CodeFinding["status"];
  rejectionReason: string | null;
  resolution: CodeFinding["resolution"];
  symbolKind: string | null;
  checked: string[];
  deletionRisk: CodeFinding["deletionRisk"];
  /** false: unused on strong evidence; null: undetermined (or stored before it was recorded). */
  isUsed: false | null;
  referenceCount: number | null;
  aiSummary: {
    status: "succeeded" | "failed";
    summary: string | null;
    whatItDoes: string | null;
    whySuspected: string | null;
    checked: string[];
    risks: string[];
    additionalChecks: string[];
    recommendation: "keep" | "investigate" | "propose_deletion" | null;
    error: string | null;
    model: string;
    generatedAt: string;
  } | null;
  updatedAt: string;
}

export function toCodeFindingView(id: string, f: CodeFinding): CodeFindingView {
  return {
    id,
    kind: f.kind,
    kindLabel: CODE_FINDING_KIND_LABELS[f.kind],
    repositoryId: f.repositoryId,
    repositoryFullName: f.repositoryFullName,
    branch: f.branch,
    commitSha: f.commitSha,
    scanId: f.scanId,
    filePath: f.filePath,
    symbol: f.symbol,
    startLine: f.startLine,
    endLine: f.endLine,
    language: f.language,
    evidence: f.evidence,
    confidence: f.confidence,
    actionable: f.actionable,
    proposedAction: f.proposedAction,
    proposedActionLabel: CLEANUP_ACTION_LABELS[f.proposedAction],
    reviewOnlyReason: f.reviewOnlyReason,
    reasons: f.reasons,
    risks: f.risks,
    related: f.related,
    snippet: f.snippet,
    status: f.status,
    rejectionReason: f.rejectionReason,
    resolution: f.resolution,
    symbolKind: f.symbolKind,
    checked: f.checked,
    deletionRisk: f.deletionRisk,
    isUsed: f.isUsed,
    referenceCount: f.referenceCount,
    aiSummary: f.aiSummary
      ? {
          status: f.aiSummary.status,
          summary: f.aiSummary.summary,
          whatItDoes: f.aiSummary.whatItDoes,
          whySuspected: f.aiSummary.whySuspected,
          checked: f.aiSummary.checked,
          risks: f.aiSummary.risks,
          additionalChecks: f.aiSummary.additionalChecks,
          recommendation: f.aiSummary.recommendation,
          error: f.aiSummary.error,
          model: f.aiSummary.model,
          generatedAt: f.aiSummary.generatedAt.toISOString(),
        }
      : null,
    updatedAt: f.updatedAt.toISOString(),
  };
}

export const CLEANUP_STATUS_LABELS: Record<CleanupStatus, string> = {
  proposed: "Proposed",
  needs_review: "Needs review",
  blocked: "Blocked",
  accepted: "Approved: creating the cleanup branch",
  committed: "Committed to cleanup branch",
  pr_open: "Pull request opened",
  ready_to_merge: "Ready to merge",
  merge_blocked: "Merge blocked",
  merged: "Merged",
  rejected: "Rejected",
  stale: "Stale: the repository changed",
  failed: "Failed",
  closed: "Pull request closed",
  superseded: "Superseded",
};

export interface ProposalView {
  id: string;
  status: CleanupStatus;
  statusLabel: string;
  patchStatus: Patch["status"];
  title: string;
  codeFindingIds: string[];
  branch: string;
  baseCommitSha: string | null;
  diff: string;
  diffTruncated: boolean;
  files: { path: string; status: string; additions: number; deletions: number; issues: { code: string; message: string }[] }[];
  deletions: Patch["deletions"];
  blockers: { code: string; message: string }[];
  warnings: { code: string; message: string }[];
  checks: Patch["validation"]["checks"];
  skippedChecks: Patch["validation"]["skipped"];
  rejectionReason: string | null;
  createdAt: string;
  pullRequest: {
    id: string;
    status: PullRequest["status"];
    number: number | null;
    url: string | null;
    headBranch: string;
    headCommitSha: string | null;
    mergeCommitSha: string | null;
    error: { code: string; message: string } | null;
    checks: PullRequest["checks"];
    baseBranch: string;
    mergeError: { code: string; message: string } | null;
    linesAdded: number | null;
    linesDeleted: number | null;
    filesCommitted: number;
    mergedAt: string | null;
  } | null;
}

export function toProposalView(id: string, p: Patch, pr: { id: string; data: PullRequest } | null): ProposalView {
  const status = cleanupStatusOf(p, pr ? pr.data : null);
  return {
    id,
    status,
    statusLabel: CLEANUP_STATUS_LABELS[status],
    patchStatus: p.status,
    title: p.title ?? "Code cleanup",
    codeFindingIds: p.codeFindingIds,
    branch: p.branch,
    baseCommitSha: p.baseCommitSha,
    diff: p.diff,
    diffTruncated: p.diffTruncated,
    files: p.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions, issues: f.issues })),
    deletions: p.deletions,
    blockers: p.blockers,
    warnings: p.warnings,
    checks: p.validation.checks,
    skippedChecks: p.validation.skipped,
    rejectionReason: p.rejectionReason,
    createdAt: p.createdAt.toISOString(),
    pullRequest: pr
      ? {
          id: pr.id,
          status: pr.data.status,
          number: pr.data.externalNumber,
          url: safeExternalUrl(pr.data.externalUrl),
          headBranch: pr.data.headBranch,
          headCommitSha: pr.data.headCommitSha,
          mergeCommitSha: pr.data.mergeCommitSha,
          error: pr.data.error,
          checks: pr.data.checks,
          baseBranch: pr.data.baseBranch,
          mergeError: pr.data.mergeError,
          linesAdded: pr.data.linesAdded,
          linesDeleted: pr.data.linesDeleted,
          filesCommitted: pr.data.committedFiles.length,
          mergedAt: pr.data.mergedAt ? pr.data.mergedAt.toISOString() : null,
        }
      : null,
  };
}
