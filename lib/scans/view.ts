import type { Scan, ScanStage, ScanStatus } from "@/domain/models/scan";

/**
 * Serializable view of a scan shared by Server Components (initial render)
 * and client Firestore listeners (live updates). Dates are ISO strings.
 */
export interface ScanMessageView {
  code: string;
  message: string;
  stage: ScanStage;
  at: string;
  retryable?: boolean;
}

export interface ScanView {
  id: string;
  repositoryId: string;
  repositoryFullName: string;
  branch: string;
  /** Commit the scan read (null until resolved, or for sources without commits). */
  commitSha: string | null;
  sdkDependencies: Scan["sdkDependencies"];
  trigger: Scan["trigger"];
  requestedBy: string;
  correlationId: string;
  currentStage: ScanStage;
  status: ScanStatus;
  progress: number;
  totalFiles: number | null;
  filesScanned: number;
  flagsDetected: number;
  findingsGenerated: number;
  warnings: ScanMessageView[];
  errors: ScanMessageView[];
  degradedStages: ScanStage[];
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  createdAt: string;
  attempt: number;
  maxAttempts: number;
  retryOf: string | null;
  retriedBy: string | null;
  cancelRequested: boolean;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toScanView(id: string, scan: Scan): ScanView {
  return {
    id,
    repositoryId: scan.repositoryId,
    repositoryFullName: scan.repositoryFullName,
    branch: scan.branch,
    commitSha: scan.commitSha,
    sdkDependencies: scan.sdkDependencies,
    trigger: scan.trigger,
    requestedBy: scan.requestedBy,
    correlationId: scan.correlationId,
    currentStage: scan.currentStage,
    status: scan.status,
    progress: scan.progress,
    totalFiles: scan.totalFiles,
    filesScanned: scan.filesScanned,
    flagsDetected: scan.flagsDetected,
    findingsGenerated: scan.findingsGenerated,
    warnings: scan.warnings.map((w) => ({ code: w.code, message: w.message, stage: w.stage, at: w.at.toISOString() })),
    errors: scan.errors.map((e) => ({ code: e.code, message: e.message, stage: e.stage, at: e.at.toISOString(), retryable: e.retryable })),
    degradedStages: scan.degradedStages,
    startedAt: iso(scan.startedAt),
    completedAt: iso(scan.completedAt),
    durationMs: scan.durationMs,
    createdAt: scan.createdAt.toISOString(),
    attempt: scan.attempt,
    maxAttempts: scan.maxAttempts,
    retryOf: scan.retryOf,
    retriedBy: scan.retriedBy,
    cancelRequested: scan.cancelRequested,
  };
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const canCancel = (scan: Pick<ScanView, "status" | "cancelRequested">) =>
  (scan.status === "pending" || scan.status === "running") && !scan.cancelRequested;

export const canRetry = (scan: Pick<ScanView, "status" | "retriedBy">) =>
  (scan.status === "failed" || scan.status === "cancelled" || scan.status === "partially_completed") && !scan.retriedBy;

/** The repository-level AI summary, serializable for the scan page (dates as ISO strings). */
export type ScanAiSummaryView = Omit<NonNullable<Scan["aiSummary"]>, "generatedAt"> & { generatedAt: string };

export function toScanAiSummaryView(summary: Scan["aiSummary"]): ScanAiSummaryView | null {
  return summary ? { ...summary, generatedAt: summary.generatedAt.toISOString() } : null;
}
