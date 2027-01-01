import type { RiskLevel } from "@/domain/models/common";
import { DEFAULT_ANALYSIS_CONFIG, type AnalysisConfig } from "@/domain/analysis/config";
import {
  ageComponent,
  codeComplexityComponent,
  daysSince,
  inactivityComponent,
  lowUsageComponent,
  permanentStateComponent,
  productionUsage,
  repositoryActivityComponent,
  totalEvaluations,
  type RawComponent,
} from "@/domain/analysis/components";
import { reason, SAFETY_BLOCKERS, type Reason, type SafetyBlocker } from "@/domain/analysis/reasons";
import {
  HEALTH_LABELS,
  type ComponentScore,
  type EvidenceItem,
  type FlagSignals,
  type HealthClassification,
  type HealthResult,
  type RecommendedAction,
} from "@/domain/analysis/types";

/**
 * Deterministic health analysis: signals + config → explainable result.
 * Pure (no I/O, no randomness, no AI); `now` is injected for reproducibility.
 */

const PROTECTED_TYPES = new Set(["kill_switch", "permission", "operational"]);
const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

interface Facts {
  ageDays: number | null;
  inactiveDays: number | null; // Infinity = never evaluated in window
  refs: number;
  /** References outside test files. */
  prodRefs: number;
  testRefs: number;
  declarations: number;
  /** Files reading flags with unresolved (dynamic) keys. */
  dynamicFiles: number;
  files: number;
  negated: number;
  hasCode: boolean;
  hasUsage: boolean;
  evaluations: number;
  prodEvaluations: number;
  prodEnabledRatio: number | null;
  perDay: number | null;
  permanentState: "enabled" | "disabled" | null;
  sparseUsage: boolean;
  fallback: "match" | "mismatch" | "unknown" | "not_applicable";
  fallbackValue: boolean | null;
  protectedType: boolean;
  highComplexity: boolean;
  onlyFeatureBranches: boolean;
  mixedInProduction: boolean;
  openReferences: number | null;
  nonProductionOnly: boolean;
  environmentNames: string[];
}

function gatherFacts(s: FlagSignals, c: AnalysisConfig, now: Date, perDay: number | null, permanentState: Facts["permanentState"]): Facts {
  const refs = s.code?.references ?? [];
  const prod = productionUsage(s, c);
  const fallbacks = [...new Set(refs.map((r) => r.fallbackValue).filter((v): v is boolean => v !== null))];
  const served = permanentState === null ? null : permanentState === "enabled";
  let fallback: Facts["fallback"] = "not_applicable";
  if (refs.length && served !== null) {
    if (!fallbacks.length || refs.some((r) => r.fallbackValue === null)) fallback = fallbacks.some((f) => f !== served) ? "mismatch" : "unknown";
    else fallback = fallbacks.every((f) => f === served) ? "match" : "mismatch";
  }
  const defaults = new Set(s.code?.defaultBranches ?? []);
  const branches = refs.map((r) => r.branch).filter((b): b is string => b !== null);
  const usageEnvs = s.usage?.environments ?? [];
  const evaluatedEnvs = usageEnvs.filter((e) => e.evaluations > 0).map((e) => e.name);
  const prodEvaluated = usageEnvs.some((e) => c.productionEnvironments.test(e.name) && e.evaluations > 0);
  return {
    ageDays: s.createdAt ? daysSince(now, s.createdAt) : null,
    inactiveDays: s.usage ? (s.usage.lastEvaluatedAt ? daysSince(now, s.usage.lastEvaluatedAt) : Number.POSITIVE_INFINITY) : null,
    refs: refs.length,
    prodRefs: refs.filter((r) => !r.inTest).length,
    testRefs: refs.filter((r) => r.inTest).length,
    declarations: s.code?.declarations?.length ?? 0,
    dynamicFiles: s.code?.dynamicReferenceFiles ?? 0,
    files: new Set(refs.map((r) => r.sourceFile)).size,
    negated: refs.filter((r) => r.negated).length,
    hasCode: s.code !== null,
    hasUsage: s.usage !== null,
    evaluations: totalEvaluations(s),
    prodEvaluations: prod.evaluations,
    prodEnabledRatio: prod.evaluations ? prod.enabled / prod.evaluations : null,
    perDay,
    permanentState,
    // Sparse = some evaluations but too few to trust. Zero evaluations over a full
    // window is strong evidence (of disuse), not weak data.
    sparseUsage: s.usage !== null && prod.evaluations > 0 && prod.evaluations < c.minEvaluations,
    fallback,
    fallbackValue: fallbacks.length === 1 ? fallbacks[0]! : null,
    protectedType: PROTECTED_TYPES.has(s.flagType),
    highComplexity: refs.length >= 10 || new Set(refs.map((r) => r.sourceFile)).size >= 5,
    onlyFeatureBranches: branches.length > 0 && branches.length === refs.length && defaults.size > 0 && branches.every((b) => !defaults.has(b)),
    mixedInProduction: s.usage !== null && prod.evaluations >= c.minEvaluations && permanentState === null,
    openReferences: s.openReferences ? s.openReferences.issues + s.openReferences.pullRequests : null,
    nonProductionOnly: evaluatedEnvs.length > 0 && !prodEvaluated,
    environmentNames: evaluatedEnvs,
  };
}

function scoreComponents(raw: RawComponent[], c: AnalysisConfig) {
  const availableWeight = raw.filter((r) => r.available).reduce((sum, r) => sum + c.weights[r.name], 0);
  const breakdown: ComponentScore[] = raw.map((r) => {
    const effective = r.available && availableWeight > 0 ? c.weights[r.name] / availableWeight : 0;
    return {
      name: r.name,
      score: Math.round(r.score),
      weight: round2(c.weights[r.name]),
      contribution: round2(r.score * effective),
      available: r.available,
      detail: r.detail,
    };
  });
  const rawScore = raw.reduce((sum, r) => sum + (r.available && availableWeight > 0 ? r.score * (c.weights[r.name] / availableWeight) : 0), 0);
  return { breakdown, score: Math.round(rawScore), availableWeight };
}

function riskLevelFor(f: Facts, s: FlagSignals, c: AnalysisConfig): RiskLevel {
  let points = 0;
  if (s.flagType === "kill_switch") points += 3;
  else if (f.protectedType) points += 2;
  if (f.fallback === "mismatch") points += 2;
  if (f.fallback === "unknown") points += 1;
  if (f.highComplexity) points += 1;
  if (f.negated > 0) points += 1;
  if (f.mixedInProduction) points += 1;
  if (f.perDay !== null && f.perDay >= c.highUsagePerDay / 10 && f.prodEvaluations > 0) points += 1;
  if ((f.openReferences ?? 0) > 0) points += 1;
  if (f.hasCode && f.prodRefs === 0 && f.prodEvaluations > 0) points += 1; // evaluated by code we can't see
  return points === 0 ? "low" : points <= 2 ? "medium" : points <= 4 ? "high" : "critical";
}

export interface AnalyzeOptions {
  config?: AnalysisConfig;
  now: Date;
}

export function analyzeFlag(signals: FlagSignals, options: AnalyzeOptions): HealthResult {
  const c = options.config ?? DEFAULT_ANALYSIS_CONFIG;
  const now = options.now;

  // ---------- 1. components and score
  const permanent = permanentStateComponent(signals, c);
  const low = lowUsageComponent(signals, c);
  const raw: RawComponent[] = [
    ageComponent(signals, c, now),
    inactivityComponent(signals, c, now),
    permanent,
    low,
    codeComplexityComponent(signals),
    repositoryActivityComponent(signals, now),
  ];
  const { breakdown, score, availableWeight } = scoreComponents(raw, c);
  const f = gatherFacts(signals, c, now, low.perDay, permanent.state);

  // ---------- 2. confidence: share of weighted signals available, less for sparse usage
  let confidence = 0.2 + 0.8 * availableWeight;
  if (f.sparseUsage) confidence *= 0.85;
  if (!f.hasCode) confidence *= 0.8;
  // "Not referenced" is weak evidence when some code looks flags up by computed keys.
  const maybeReadDynamically = f.hasCode && f.prodRefs === 0 && f.dynamicFiles > 0;
  if (maybeReadDynamically) confidence *= 0.7;
  confidence = round2(Math.min(1, confidence));

  // ---------- 3. reasons (facts) in a stable order
  const reasons: Reason[] = [];
  if (!f.hasCode) reasons.push(reason("NO_CODE_SCAN"));
  if (!f.hasUsage) reasons.push(reason("NO_USAGE_DATA"));
  if (f.sparseUsage) reasons.push(reason("SPARSE_USAGE", { evaluations: f.prodEvaluations, min: c.minEvaluations }));
  if (f.hasCode) reasons.push(f.refs === 0 ? reason("NO_CODE_REFERENCES") : reason("CODE_REFERENCES", { count: f.refs, files: f.files }));
  if (f.hasCode && f.refs > 0 && f.prodRefs === 0) reasons.push(reason("ONLY_TEST_REFERENCES", { count: f.testRefs }));
  else if (f.testRefs > 0) reasons.push(reason("TEST_REFERENCES", { count: f.testRefs }));
  if (f.declarations > 0) {
    const locations = (signals.code?.declarations ?? []).slice(0, 3).map((d) => `${d.sourceFile}:${d.lineNumber}`).join(", ");
    reasons.push(reason("DECLARED_IN_CONFIG", { locations: f.declarations > 3 ? `${locations}, …` : locations }));
  }
  if (maybeReadDynamically) reasons.push(reason("DYNAMIC_REFERENCES_PRESENT", { files: f.dynamicFiles }));
  if (f.onlyFeatureBranches) reasons.push(reason("ONLY_ON_FEATURE_BRANCHES"));
  if (f.highComplexity) reasons.push(reason("HIGH_COMPLEXITY", { count: f.refs, files: f.files }));
  if (f.negated) reasons.push(reason("NEGATED_REFERENCES", { count: f.negated }));
  if (f.inactiveDays === Number.POSITIVE_INFINITY) reasons.push(reason("NEVER_EVALUATED", { days: signals.usage!.windowDays }));
  else if (f.inactiveDays !== null) {
    reasons.push(
      f.inactiveDays >= c.staleAfterDays
        ? reason("INACTIVE", { days: f.inactiveDays, staleAfter: c.staleAfterDays })
        : reason("RECENTLY_EVALUATED", { days: f.inactiveDays }),
    );
  }
  if (f.perDay !== null && low.score >= 50 && f.evaluations > 0) reasons.push(reason("LOW_USAGE", { perDay: f.perDay.toFixed(1) }));
  if (f.permanentState && permanent.ratio !== null) {
    reasons.push(reason(f.permanentState === "enabled" ? "PERMANENTLY_ENABLED" : "PERMANENTLY_DISABLED", { ratio: pct(permanent.ratio), evaluations: f.prodEvaluations }));
  }
  if (f.mixedInProduction && f.prodEnabledRatio !== null) reasons.push(reason("MIXED_VALUES", { ratio: pct(f.prodEnabledRatio) }));
  if (f.nonProductionOnly) reasons.push(reason("NOT_IN_PRODUCTION", { environments: f.environmentNames.join(", ") }));
  if (f.environmentNames.length > 1) reasons.push(reason("MULTIPLE_ENVIRONMENTS", { count: f.environmentNames.length }));
  if (f.ageDays !== null) reasons.push(f.ageDays >= c.staleAfterDays ? reason("OLD_FLAG", { days: f.ageDays }) : reason("NEW_FLAG", { days: f.ageDays }));
  if (signals.repository?.archived) reasons.push(reason("REPOSITORY_ARCHIVED"));
  else if (signals.repository?.lastCommitAt) {
    const days = daysSince(now, signals.repository.lastCommitAt);
    if (days > 90) reasons.push(reason("REPOSITORY_INACTIVE", { days }));
    else if (signals.repository.commitsLast90Days) reasons.push(reason("REPOSITORY_ACTIVE", { commits: signals.repository.commitsLast90Days }));
  }
  if (f.protectedType) reasons.push(reason("KILL_SWITCH", { type: signals.flagType.replace("_", " ") }));
  if (f.fallback === "mismatch") {
    reasons.push(reason("FALLBACK_MISMATCH", { fallback: String(f.fallbackValue ?? "a different value"), served: f.permanentState === "enabled" ? "ON" : "OFF" }));
  }
  if (f.fallback === "unknown") reasons.push(reason("FALLBACK_UNKNOWN"));
  if (!signals.ownerKnown) reasons.push(reason("NO_OWNER"));
  if ((f.openReferences ?? 0) > 0) reasons.push(reason("OPEN_REFERENCES", { count: f.openReferences! }));

  // ---------- 4. classification (ordered rules)
  const staleish = score >= c.possiblyStaleScore || f.permanentState !== null;
  // Still being evaluated (recently) with mixed values long after it should have concluded.
  const longRunningExperiment =
    f.mixedInProduction &&
    f.ageDays !== null &&
    f.ageDays > c.abandonedAfterDays &&
    f.inactiveDays !== null &&
    f.inactiveDays < c.staleAfterDays;
  const inactiveLongEnough =
    f.inactiveDays !== null ? f.inactiveDays >= c.abandonedAfterDays : f.ageDays !== null && f.ageDays >= c.abandonedAfterDays;

  let classification: HealthClassification;
  if ((!f.hasCode && !f.hasUsage) || confidence < c.minConfidence) {
    classification = "unknown";
    reasons.unshift(
      reason("INSUFFICIENT_DATA", {
        detail: !f.hasCode && !f.hasUsage ? "no code scan and no usage data" : `confidence ${confidence} is below ${c.minConfidence}`,
      }),
    );
  } else if (f.hasCode && f.prodRefs === 0) {
    // Not read by production code (references only in tests, or none at all).
    classification = "unused";
  } else if (f.onlyFeatureBranches) {
    classification = "active";
    // A fallback mismatch raises risk and blocks automatic cleanup, but doesn't by itself make a
    // flag High Risk: most rolled-out flags still default to false in code.
  } else if (longRunningExperiment || (staleish && (f.protectedType || f.highComplexity))) {
    classification = "high_risk";
    if (longRunningExperiment) reasons.push(reason("LONG_RUNNING_EXPERIMENT", { days: c.abandonedAfterDays }));
  } else if (score >= c.abandonedScore && inactiveLongEnough && f.hasUsage) {
    classification = "abandoned";
  } else if (staleish) {
    // Missing telemetry is not proof of inactivity: without usage data the most is Possibly Stale.
    if (score >= c.abandonedScore && inactiveLongEnough && !f.hasUsage) reasons.push(reason("ABANDONED_NEEDS_USAGE"));
    classification = "possibly_stale";
  } else {
    classification = "active";
  }
  if (classification !== "unknown" && classification !== "unused") {
    reasons.push(
      score >= c.abandonedScore
        ? reason("SCORE_ABOVE_ABANDONED", { score, threshold: c.abandonedScore })
        : score >= c.possiblyStaleScore
          ? reason("SCORE_ABOVE_STALE", { score, threshold: c.possiblyStaleScore })
          : reason("SCORE_BELOW_STALE", { score, threshold: c.possiblyStaleScore }),
    );
  }

  // ---------- 5. risk and safety gates (deterministic; nothing downstream may override)
  const riskLevel = riskLevelFor(f, signals, c);
  const blockers: SafetyBlocker[] = [];
  if (classification !== "abandoned" && classification !== "unused") blockers.push("NOT_REMOVABLE_CLASSIFICATION");
  if (riskLevel !== "low") blockers.push("RISK_NOT_LOW");
  if (confidence < c.autoCleanupMinConfidence) blockers.push("LOW_CONFIDENCE");
  if (f.protectedType) blockers.push("PROTECTED_FLAG_TYPE");
  if (f.refs > c.autoCleanupMaxReferences) blockers.push("TOO_MANY_REFERENCES");
  if (f.negated > 0) blockers.push("NEGATED_USAGE");
  if ((f.openReferences ?? 0) > 0) blockers.push("OPEN_REFERENCES");
  if (f.inactiveDays !== null && f.inactiveDays < c.staleAfterDays) blockers.push("RECENT_ACTIVITY");
  if (classification === "abandoned") {
    // Removing code needs to know which branch survives: a proven permanent value whose
    // fallback matches, or no evaluations at all with a consistent, known fallback.
    const neverEvaluated = f.inactiveDays === Number.POSITIVE_INFINITY;
    const fallbacksKnown = (signals.code?.references ?? []).every((r) => r.fallbackValue !== null);
    if (f.permanentState === null && !neverEvaluated) blockers.push("STATE_NOT_PERMANENT");
    else if (f.permanentState !== null ? f.fallback !== "match" : !fallbacksKnown || f.fallbackValue === null) blockers.push("FALLBACK_NOT_SAFE");
  }
  if (classification === "unused" && f.prodEvaluations > 0) blockers.push("RECENT_ACTIVITY");
  if (maybeReadDynamically) blockers.push("DYNAMIC_REFERENCES");
  if (classification === "unused" && f.testRefs > 0) blockers.push("TEST_REFERENCES_REMAIN");
  const uniqueBlockers = [...new Set(blockers)];
  const automaticCleanupSafe = uniqueBlockers.length === 0;
  const requiresManualReview = classification !== "active" && !automaticCleanupSafe;

  // ---------- 6. action, evidence, explanation
  const recommendedAction: RecommendedAction = {
    unknown: "collect_more_data",
    active: "keep",
    unused: "remove_from_provider",
    high_risk: "investigate_risk",
    abandoned: "remove_flag_and_dead_code",
    possibly_stale: "review_and_remove",
  }[classification] as RecommendedAction;

  const evidence = buildEvidence(signals, f, c, now);
  const explanation = [
    `${HEALTH_LABELS[classification]}: staleness ${score}/100, confidence ${confidence}, ${riskLevel} risk.`,
    ...reasons.map((r) => r.message),
    automaticCleanupSafe
      ? "Automatic cleanup is safe: all deterministic safety checks passed."
      : classification === "active"
        ? "No cleanup recommended."
        : `Manual review required: ${uniqueBlockers.map((b) => SAFETY_BLOCKERS[b]).join(" ")}`,
  ].join(" ");

  const result: HealthResult = {
    flagKey: signals.flagKey,
    classification,
    score,
    confidence,
    reasonCodes: [...new Set(reasons.map((r) => r.code))],
    explanation,
    recommendedAction,
    riskLevel,
    evidence,
    automaticCleanupSafe,
    requiresManualReview,
    safetyBlockers: uniqueBlockers,
    breakdown,
    permanentState: f.permanentState,
  };
  return deepFreeze(result);
}

function buildEvidence(s: FlagSignals, f: Facts, c: AnalysisConfig, now: Date): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  items.push({ kind: "config", label: "Flag type", value: s.flagType });
  if (f.ageDays !== null) items.push({ kind: "config", label: "Age (days)", value: f.ageDays });
  if (s.usage) {
    items.push({ kind: "usage", label: "Last evaluated", value: s.usage.lastEvaluatedAt?.toISOString() ?? null });
    items.push({ kind: "usage", label: `Evaluations (${s.usage.windowDays} days)`, value: f.evaluations });
    for (const env of s.usage.environments) {
      items.push({ kind: "usage", label: `Evaluations in ${env.name}`, value: `${env.evaluations} (${env.enabledEvaluations} ON)` });
    }
    if (f.permanentState) items.push({ kind: "usage", label: "Permanent production value", value: f.permanentState });
  }
  if (s.code) {
    items.push({ kind: "code", label: "Code references", value: f.refs });
    if (f.testRefs) items.push({ kind: "code", label: "References in tests", value: f.testRefs });
    if (f.dynamicFiles) items.push({ kind: "code", label: "Files with dynamic flag keys", value: f.dynamicFiles });
    for (const d of (s.code.declarations ?? []).slice(0, 10)) {
      items.push({
        kind: "config",
        label: `Declared (${d.provider})`,
        value: d.defaultValue,
        location: { sourceFile: d.sourceFile, lineNumber: d.lineNumber },
      });
    }
    if (s.code.lastReferencedAt) items.push({ kind: "code", label: "Last seen in code", value: s.code.lastReferencedAt.toISOString() });
    for (const ref of s.code.references.slice(0, 20)) {
      items.push({
        kind: "code",
        label: `${ref.negated ? "Negated reference" : ref.conditional ? "Conditional reference" : "Reference"}${ref.inTest ? " (test)" : ""}`,
        value: ref.fallbackValue,
        location: { sourceFile: ref.sourceFile, lineNumber: ref.lineNumber },
      });
    }
    const covered = new Set(s.code.references.map((r) => r.branch).filter(Boolean));
    if (s.code.trackedBranches.length) {
      items.push({ kind: "code", label: "Branch coverage", value: `${covered.size}/${s.code.trackedBranches.length} tracked branches` });
    }
  }
  if (s.repository) {
    items.push({
      kind: "repository",
      label: "Repository last commit (days ago)",
      value: s.repository.lastCommitAt ? daysSince(now, s.repository.lastCommitAt) : null,
    });
    if (s.repository.commitsLast90Days !== null) items.push({ kind: "repository", label: "Commits in last 90 days", value: s.repository.commitsLast90Days });
  }
  if (s.openReferences) items.push({ kind: "process", label: "Open issues/PRs referencing flag", value: f.openReferences });
  items.push({ kind: "config", label: "Fallback vs served value", value: f.fallback });
  items.push({ kind: "config", label: "Thresholds (stale/abandoned)", value: `${c.possiblyStaleScore}/${c.abandonedScore}` });
  return items;
}

/** Deterministic results are immutable: later layers (AI, UI) cannot alter them. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}
