import type { ScanStage } from "@/domain/models/scan";

/**
 * Overall progress (0–100) per stage. Work stages own a band; detection is
 * the longest, so it gets the widest band and reports per-file progress.
 */
const BANDS: Record<ScanStage, [number, number]> = {
  created: [0, 0],
  queued: [2, 2],
  fetching_repository: [3, 8],
  detecting_flags: [8, 60],
  loading_usage_logs: [60, 68],
  computing_metrics: [68, 82],
  ai_enrichment: [82, 90],
  generating_findings: [90, 99],
  completed: [100, 100],
  partially_completed: [100, 100],
  failed: [0, 100],
  cancelled: [0, 100],
};

/** Progress at `fraction` (0–1) of the way through `stage`, rounded to one decimal. */
export function progressFor(stage: ScanStage, fraction = 0): number {
  const [start, end] = BANDS[stage];
  const f = Math.min(1, Math.max(0, fraction));
  return Math.round((start + (end - start) * f) * 10) / 10;
}

/** Failed/cancelled scans keep the progress they reached. */
export function terminalProgress(stage: ScanStage, reached: number): number {
  return stage === "completed" || stage === "partially_completed" ? 100 : reached;
}
