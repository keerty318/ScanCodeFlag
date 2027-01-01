import type { Patch, PatchStatus } from "@/domain/models/patch";

/** Serializable patch for the finding page (no artifact path or hashes). */
export interface PatchView {
  id: string;
  /** null for code cleanups. */
  flagKey: string | null;
  status: PatchStatus;
  keptValue: boolean | null;
  blockers: Patch["blockers"];
  candidateFiles: string[];
  approvedFiles: string[];
  files: Patch["files"];
  summary: Patch["summary"];
  validation: Patch["validation"];
  /** Non-blocking notices for the reviewer. */
  warnings: Patch["warnings"];
  /** Commit the files were read from (null when unknown). */
  baseCommitSha: string | null;
  diff: string;
  diffTruncated: boolean;
  engineVersion: string;
  generatedBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy: string | null;
  rejectionReason: string | null;
  createdAt: string;
  /** False when the finding was re-analysed after generation (approval would be refused). */
  current: boolean;
}

export const PATCH_STATUS_LABELS: Record<PatchStatus, string> = {
  blocked: "Blocked",
  needs_review: "Needs manual review",
  ready: "Ready for approval",
  approved: "Approved",
  rejected: "Rejected",
  superseded: "Superseded",
  stale: "Stale: the repository changed",
};

export function toPatchView(id: string, p: Patch, findingScanId: string | null): PatchView {
  return {
    id,
    flagKey: p.flagKey,
    status: p.status,
    keptValue: p.keptValue,
    blockers: p.blockers,
    candidateFiles: p.candidateFiles,
    approvedFiles: p.approvedFiles,
    files: p.files,
    summary: p.summary,
    validation: p.validation,
    warnings: p.warnings,
    baseCommitSha: p.baseCommitSha,
    diff: p.diff,
    diffTruncated: p.diffTruncated,
    engineVersion: p.engineVersion,
    generatedBy: p.generatedBy,
    approvedBy: p.approvedBy,
    approvedAt: p.approvedAt?.toISOString() ?? null,
    rejectedBy: p.rejectedBy,
    rejectionReason: p.rejectionReason,
    createdAt: p.createdAt.toISOString(),
    current: p.findingScanId === findingScanId,
  };
}
