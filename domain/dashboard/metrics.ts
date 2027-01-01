import { isActionable, type HealthClassification } from "@/domain/dashboard/filters";
import type { RiskLevel } from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { CLEANUP_ELIGIBLE, type FindingStatus } from "@/domain/models/finding";
import type { ScanSummary } from "@/domain/models/scan";

export interface MetricFlag {
  classification: HealthClassification;
  risk: RiskLevel;
}

export interface MetricFinding {
  classification: HealthClassification;
  status: FindingStatus;
  snoozedUntil: string | null;
}

export interface DashboardMetrics {
  totalFlags: number;
  byClassification: Record<HealthClassification, number>;
  /** Flags classified High Risk, or rated high/critical risk. */
  highRisk: number;
  /** Actionable findings whose (effective) classification allows cleanup. */
  cleanupOpportunities: number;
  /** Findings awaiting a decision (actionable). */
  openFindings: number;
  approvedCleanups: number;
}

const zeroes = () => Object.fromEntries(HEALTH_CLASSIFICATIONS.map((c) => [c, 0])) as Record<HealthClassification, number>;

export function computeDashboardMetrics(flags: readonly MetricFlag[], findings: readonly MetricFinding[], now: Date): DashboardMetrics {
  const byClassification = zeroes();
  for (const f of flags) byClassification[f.classification]++;
  const actionable = findings.filter((f) => isActionable(f, now));
  return {
    totalFlags: flags.length,
    byClassification,
    highRisk: flags.filter((f) => f.classification === "high_risk" || f.risk === "high" || f.risk === "critical").length,
    cleanupOpportunities: actionable.filter((f) => CLEANUP_ELIGIBLE.includes(f.classification)).length,
    openFindings: actionable.length,
    approvedCleanups: findings.filter((f) => f.status === "approved").length,
  };
}

export interface TrendScan {
  repositoryId: string;
  branch: string;
  completedAt: string | null;
  summary: ScanSummary | null;
}

export interface TrendPoint {
  date: string;
  total: number;
  byClassification: Record<HealthClassification, number>;
  cleanupOpportunities: number;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Daily classification counts over `days` days. Each day sums, per
 * repository and branch, the latest completed scan at the end of that day, so
 * scanning one repository never hides another's numbers.
 */
export function buildClassificationTrend(scans: readonly TrendScan[], now: Date, days = 30): TrendPoint[] {
  const done = scans
    .filter((s): s is TrendScan & { completedAt: string; summary: ScanSummary } => !!s.completedAt && !!s.summary)
    .map((s) => ({ ...s, at: new Date(s.completedAt).getTime() }))
    .sort((a, b) => a.at - b.at);
  const endOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAY_MS - 1;

  const points: TrendPoint[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const end = endOfToday - i * DAY_MS;
    const latest = new Map<string, ScanSummary>();
    for (const s of done) {
      if (s.at > end) break;
      latest.set(`${s.repositoryId}\u0000${s.branch}`, s.summary);
    }
    const byClassification = zeroes();
    let total = 0;
    let cleanupOpportunities = 0;
    for (const summary of latest.values()) {
      total += summary.flags;
      cleanupOpportunities += summary.cleanupOpportunities;
      for (const c of HEALTH_CLASSIFICATIONS) byClassification[c] += summary.byClassification[c] ?? 0;
    }
    points.push({ date: new Date(end).toISOString().slice(0, 10), total, byClassification, cleanupOpportunities });
  }
  return points;
}
