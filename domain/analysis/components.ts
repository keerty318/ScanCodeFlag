import type { AnalysisConfig } from "@/domain/analysis/config";
import type { ComponentName, FlagSignals } from "@/domain/analysis/types";

/**
 * The six staleness components. Each is a pure function of the signals and
 * returns 0–100 plus a plain-language detail. `available: false` means the
 * signal is missing: the component is excluded and its weight redistributed.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `date` to `now`; future dates (clock skew) count as 0. */
export function daysSince(now: Date, date: Date): number {
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
}

export const clamp = (value: number, min = 0, max = 100) => Math.min(max, Math.max(min, value));

export interface RawComponent {
  name: ComponentName;
  score: number;
  available: boolean;
  detail: string;
}

const missing = (name: ComponentName, detail: string): RawComponent => ({ name, score: 0, available: false, detail });

/** Production environments, or all environments when none look like production. */
export function productionUsage(signals: FlagSignals, config: AnalysisConfig) {
  const envs = signals.usage?.environments ?? [];
  const prod = envs.filter((e) => config.productionEnvironments.test(e.name));
  const scope = prod.length ? prod : envs;
  const evaluations = scope.reduce((s, e) => s + e.evaluations, 0);
  const enabled = scope.reduce((s, e) => s + e.enabledEvaluations, 0);
  return { isProduction: prod.length > 0, evaluations, enabled, disabled: evaluations - enabled, environments: scope.map((e) => e.name) };
}

export function totalEvaluations(signals: FlagSignals): number {
  return (signals.usage?.environments ?? []).reduce((s, e) => s + e.evaluations, 0);
}

// ---------------------------------------------------------------- components

/** 0 at creation, rising linearly to 100 at maxAgeDays. */
export function ageComponent(s: FlagSignals, c: AnalysisConfig, now: Date): RawComponent {
  if (!s.createdAt) return missing("age", "Creation date unknown.");
  const days = daysSince(now, s.createdAt);
  return { name: "age", score: clamp((days / c.maxAgeDays) * 100), available: true, detail: `${days} days old (saturates at ${c.maxAgeDays}).` };
}

/**
 * Days since the last evaluation: 0 → 0, staleAfterDays → 50,
 * 2 × staleAfterDays or more → 100. No evaluation in the usage window → 100.
 */
export function inactivityComponent(s: FlagSignals, c: AnalysisConfig, now: Date): RawComponent {
  if (!s.usage) return missing("inactivity", "No usage data imported.");
  if (!s.usage.lastEvaluatedAt) {
    return { name: "inactivity", score: 100, available: true, detail: `No evaluations in the ${s.usage.windowDays}-day usage window.` };
  }
  const days = daysSince(now, s.usage.lastEvaluatedAt);
  const stale = c.staleAfterDays;
  const score = days <= stale ? (days / stale) * 50 : clamp(50 + ((days - stale) / stale) * 50);
  return { name: "inactivity", score, available: true, detail: `Last evaluated ${days} days ago (stale after ${stale}).` };
}

/**
 * How one-sided production values are: ratio of the dominant value, mapped
 * linearly from 0.5 (even split → 0) to permanentStateRatio (→ 100).
 * Needs at least minEvaluations.
 */
export function permanentStateComponent(s: FlagSignals, c: AnalysisConfig): RawComponent & { state: "enabled" | "disabled" | null; ratio: number | null } {
  if (!s.usage) return { ...missing("permanentState", "No usage data imported."), state: null, ratio: null };
  const prod = productionUsage(s, c);
  if (prod.evaluations < c.minEvaluations) {
    return {
      ...missing("permanentState", `${prod.evaluations} evaluations, need ${c.minEvaluations} to judge the served value.`),
      state: null,
      ratio: null,
    };
  }
  const dominant = Math.max(prod.enabled, prod.disabled);
  const ratio = dominant / prod.evaluations;
  const permanent = ratio >= c.permanentStateRatio;
  const score = clamp(((ratio - 0.5) / (c.permanentStateRatio - 0.5)) * 100);
  const value = prod.enabled >= prod.disabled ? "ON" : "OFF";
  return {
    name: "permanentState",
    score,
    available: true,
    state: permanent ? (prod.enabled >= prod.disabled ? "enabled" : "disabled") : null,
    ratio,
    detail: `${(ratio * 100).toFixed(1)}% of ${prod.evaluations} ${prod.isProduction ? "production" : "all-environment"} evaluations served ${value}.`,
  };
}

/** Log-scaled evaluations per day: 0/day → 100, ≥ highUsagePerDay → 0. */
export function lowUsageComponent(s: FlagSignals, c: AnalysisConfig): RawComponent & { perDay: number | null } {
  if (!s.usage) return { ...missing("lowUsage", "No usage data imported."), perDay: null };
  const perDay = totalEvaluations(s) / Math.max(1, s.usage.windowDays);
  const score = clamp(100 * (1 - Math.log10(1 + perDay) / Math.log10(1 + c.highUsagePerDay)));
  return { name: "lowUsage", score, available: true, perDay, detail: `${perDay.toFixed(1)} evaluations/day over ${s.usage.windowDays} days.` };
}

/**
 * Cleanup debt carried by the code: 8 points per reference, 6 per extra file,
 * 6 per negated reference. No references → 0.
 */
export function codeComplexityComponent(s: FlagSignals): RawComponent {
  if (!s.code) return missing("codeComplexity", "No code scan yet.");
  const refs = s.code.references;
  const files = new Set(refs.map((r) => r.sourceFile)).size;
  const negated = refs.filter((r) => r.negated).length;
  const score = refs.length === 0 ? 0 : clamp(refs.length * 8 + Math.max(0, files - 1) * 6 + negated * 6);
  return { name: "codeComplexity", score, available: true, detail: `${refs.length} references in ${files} files (${negated} negated).` };
}

/**
 * Dormant repositories make stale flags more likely: days since last commit
 * mapped 30 → 0 to 365 → 100; no commits in 90 days → at least 60; archived → 100.
 */
export function repositoryActivityComponent(s: FlagSignals, now: Date): RawComponent {
  if (!s.repository) return missing("repositoryActivity", "No repository activity data.");
  if (s.repository.archived) return { name: "repositoryActivity", score: 100, available: true, detail: "Repository is archived." };
  if (!s.repository.lastCommitAt) return missing("repositoryActivity", "Last commit date unknown.");
  const days = daysSince(now, s.repository.lastCommitAt);
  let score = clamp(((days - 30) / (365 - 30)) * 100);
  if (s.repository.commitsLast90Days === 0) score = Math.max(score, 60);
  const commits = s.repository.commitsLast90Days;
  return {
    name: "repositoryActivity",
    score,
    available: true,
    detail: `Last commit ${days} days ago${commits === null ? "" : `, ${commits} commits in 90 days`}.`,
  };
}
