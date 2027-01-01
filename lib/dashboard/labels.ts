import { HEALTH_LABELS, type HealthClassification, type RecommendedAction } from "@/domain/analysis/types";
import type { RiskLevel } from "@/domain/models/common";

export { HEALTH_LABELS };

export const HEALTH_DESCRIPTIONS: Record<HealthClassification, string> = {
  active: "Evaluated recently with mixed values: in real use.",
  possibly_stale: "Signals point to staleness, but the evidence is not conclusive.",
  abandoned: "Not evaluated for a long time, or permanently serving one value.",
  unused: "Not referenced in code, and usage data confirms it is not evaluated.",
  high_risk: "Risky to change: fallback mismatches, protected types or wide reach.",
  unknown: "Not enough data (for example, no usage imported) to classify it.",
};

/** Tailwind classes per classification (badge tones; readable in both themes). */
export const HEALTH_TONES: Record<HealthClassification, string> = {
  active: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  possibly_stale: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  abandoned: "bg-orange-500/15 text-orange-700 dark:text-orange-400",
  unused: "bg-slate-500/15 text-slate-700 dark:text-slate-300",
  high_risk: "bg-red-500/15 text-red-700 dark:text-red-400",
  unknown: "bg-muted text-muted-foreground",
};

/** Chart colours (CSS colours that work on light and dark backgrounds). */
export const HEALTH_CHART_COLORS: Record<HealthClassification, string> = {
  active: "#10b981",
  possibly_stale: "#f59e0b",
  abandoned: "#f97316",
  unused: "#64748b",
  high_risk: "#ef4444",
  unknown: "#a1a1aa",
};

export const RISK_LABELS: Record<RiskLevel, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
export const RISK_TONES: Record<RiskLevel, string> = {
  low: "bg-muted text-muted-foreground",
  medium: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  high: "bg-orange-500/15 text-orange-700 dark:text-orange-400",
  critical: "bg-red-500/15 text-red-700 dark:text-red-400",
};

export const RECOMMENDED_ACTION_LABELS: Record<RecommendedAction, { title: string; description: string }> = {
  keep: { title: "Keep the flag", description: "It is in active use. No cleanup is needed." },
  monitor: { title: "Monitor", description: "Re-check after the next scan; it may become stale soon." },
  collect_more_data: { title: "Collect more data", description: "Import usage logs or run a scan so the flag can be classified." },
  review_and_remove: { title: "Review, then remove", description: "Likely stale. Confirm with the owner, then approve cleanup." },
  remove_flag_and_dead_code: { title: "Remove flag and dead code", description: "Remove the flag checks and the branch production never takes." },
  remove_from_provider: { title: "Remove from the flag provider", description: "Not referenced in code; retire it in the provider." },
  investigate_risk: { title: "Investigate the risk", description: "Resolve the risk signals before any cleanup." },
};

const DETECTOR_NAMES: Record<string, string> = {
  generic: "Generic",
  launchdarkly: "LaunchDarkly",
  unleash: "Unleash",
  "firebase-remote-config": "Firebase Remote Config",
  configcat: "ConfigCat",
  split: "Split",
  env: "Environment variable",
  "environment-variable": "Environment variable",
  custom: "Custom rule",
};

/** "launchdarkly:variation" → "LaunchDarkly · variation". */
export function formatDetectionMethod(method: string): string {
  const [detector = method, pattern] = method.split(":");
  const name = DETECTOR_NAMES[detector] ?? detector;
  return pattern ? `${name} · ${pattern}` : name;
}

/** "NO_USAGE_DATA" → "No usage data". */
export function humanizeCode(code: string): string {
  const text = code.toLowerCase().replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
