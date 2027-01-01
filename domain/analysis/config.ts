import { DEFAULT_SETTINGS, analysisSettingsSchema, type SettingsValues } from "@/domain/models/settings";
import type { ComponentName } from "@/domain/analysis/types";

/** Resolved, validated engine configuration (organization settings + defaults). */
export interface AnalysisConfig {
  weights: Record<ComponentName, number>;
  staleAfterDays: number;
  possiblyStaleScore: number;
  abandonedScore: number;
  abandonedAfterDays: number;
  maxAgeDays: number;
  permanentStateRatio: number;
  minEvaluations: number;
  highUsagePerDay: number;
  minConfidence: number;
  autoCleanupMaxReferences: number;
  autoCleanupMinConfidence: number;
  /** Environment names treated as production. */
  productionEnvironments: RegExp;
}

export class AnalysisConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalysisConfigError";
  }
}

/** Weights are relative: normalise so they sum to exactly 1. */
export function normalizeWeights(weights: Record<ComponentName, number>): Record<ComponentName, number> {
  const entries = Object.entries(weights) as [ComponentName, number][];
  if (entries.some(([, w]) => !Number.isFinite(w) || w < 0)) {
    throw new AnalysisConfigError("Weights must be non-negative numbers.");
  }
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  if (total <= 0) throw new AnalysisConfigError("At least one weight must be above 0.");
  return Object.fromEntries(entries.map(([k, w]) => [k, w / total])) as Record<ComponentName, number>;
}

export function resolveAnalysisConfig(
  analysis: SettingsValues["analysis"] = DEFAULT_SETTINGS.analysis,
  general: Pick<SettingsValues["general"], "staleAfterDays"> = DEFAULT_SETTINGS.general,
): AnalysisConfig {
  const parsed = analysisSettingsSchema.safeParse(analysis);
  if (!parsed.success) throw new AnalysisConfigError(parsed.error.issues[0]?.message ?? "Invalid analysis settings.");
  const a = parsed.data;
  if (a.abandonedAfterDays < general.staleAfterDays) {
    throw new AnalysisConfigError("abandonedAfterDays must be at least the staleAfterDays setting.");
  }
  return {
    ...a,
    weights: normalizeWeights(a.weights),
    staleAfterDays: general.staleAfterDays,
    productionEnvironments: /^(prod|production|prd|live)([-_.].*)?$/i,
  };
}

export const DEFAULT_ANALYSIS_CONFIG = resolveAnalysisConfig();
