import type { HealthResult } from "@/domain/analysis/types";
import { MAX_FINDING_REFERENCES, type FindingDraft, type FindingType } from "@/domain/models/finding";

/** A code reference as recorded by a scan (domain/scans/artifacts StateReference). */
export interface ScannedReference {
  sourceFile: string;
  lineNumber: number;
  column: number;
  codeSnippet: string;
  language: string;
  detectionMethod: string;
  negated: boolean;
  conditionalKind: string;
  inTest?: boolean;
}

export interface UsageAggregateInput {
  environment: string;
  evaluations: number;
  enabledEvaluations: number;
  lastSeenAt: Date;
}

export interface FindingContext {
  repositoryId: string;
  branch: string;
  scanId?: string | null;
  environment?: string | null;
  lastUsageDate?: Date | null;
  references?: readonly ScannedReference[];
  /** Null/undefined = no usage data imported. */
  usage?: { windowDays: number; aggregates: readonly UsageAggregateInput[] } | null;
  /** When the scan ran (becomes lastDetectedAt when the flag is in code). */
  detectedAt?: Date | null;
  aiSummary?: string | null;
  aiAnalysis?: FindingDraft["aiAnalysis"];
}

const uniqueSorted = (values: Iterable<string>, max: number) => [...new Set(values)].filter(Boolean).sort().slice(0, max);

/** Per-environment usage roll-up; null when there is no usage data. */
export function summarizeUsage(usage: FindingContext["usage"]): FindingDraft["usageSummary"] {
  if (!usage || usage.windowDays <= 0) return null;
  const environments = usage.aggregates
    .map((a) => ({ name: a.environment, evaluations: a.evaluations, enabledEvaluations: a.enabledEvaluations, lastEvaluatedAt: a.lastSeenAt }))
    .sort((a, b) => b.evaluations - a.evaluations || a.name.localeCompare(b.name))
    .slice(0, 50);
  const lastEvaluatedAt = environments.reduce<Date | null>((max, e) => (!max || e.lastEvaluatedAt > max ? e.lastEvaluatedAt : max), null);
  return {
    windowDays: usage.windowDays,
    evaluationCount: environments.reduce((n, e) => n + e.evaluations, 0),
    enabledEvaluations: environments.reduce((n, e) => n + e.enabledEvaluations, 0),
    lastEvaluatedAt,
    environments,
  };
}

/** Deduplicated (file, line) references in path order, capped for storage. */
export function toSourceReferences(references: readonly ScannedReference[]): NonNullable<FindingDraft["sourceReferences"]> {
  const seen = new Set<string>();
  return [...references]
    .sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.lineNumber - b.lineNumber)
    .filter((r) => {
      const key = `${r.sourceFile}:${r.lineNumber}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_FINDING_REFERENCES)
    .map((r) => ({
      filePath: r.sourceFile,
      line: r.lineNumber,
      column: r.column,
      snippet: r.codeSnippet.slice(0, 300),
      language: r.language,
      detectionMethod: r.detectionMethod,
      negated: r.negated,
      conditional: r.conditionalKind !== "none" && r.conditionalKind !== "assignment",
      inTest: r.inTest ?? false,
    }));
}

/**
 * Converts a deterministic health result into a finding draft for
 * FindingService.recordDrafts. Active flags produce no finding; Unknown
 * produces none either (there is nothing actionable to triage yet).
 */
export function healthToFindingDraft(result: HealthResult, context: FindingContext): FindingDraft | null {
  if (result.classification === "active" || result.classification === "unknown") return null;

  let type: FindingType = "stale_flag";
  if (result.classification === "unused") type = "unused_flag";
  else if (result.permanentState === "enabled") type = "fully_rolled_out";
  else if (result.permanentState === "disabled") type = "dead_branch";

  const evidence = result.evidence
    .filter((e) => e.location)
    .slice(0, 50)
    .map((e) => ({ filePath: e.location!.sourceFile, line: e.location!.lineNumber, snippet: e.label }));

  const references = context.references ?? [];
  const usageSummary = summarizeUsage(context.usage);

  return {
    flagKey: result.flagKey,
    repositoryId: context.repositoryId,
    branch: context.branch,
    environment: context.environment ?? null,
    scanId: context.scanId ?? null,
    type,
    classification: result.automaticCleanupSafe ? "safe_to_remove" : "review_required",
    risk: result.riskLevel,
    score: result.score,
    explanation: result.explanation.slice(0, 4000),
    evidence,
    lastUsageDate: context.lastUsageDate ?? usageSummary?.lastEvaluatedAt ?? null,
    healthClassification: result.classification,
    confidence: result.confidence,
    reasonCodes: result.reasonCodes.slice(0, 40),
    recommendedAction: result.recommendedAction,
    automaticCleanupSafe: result.automaticCleanupSafe,
    requiresManualReview: result.requiresManualReview,
    scoreBreakdown: Object.fromEntries(
      result.breakdown.map((b) => [b.name, { score: b.score, weight: b.weight, contribution: b.contribution, available: b.available }]),
    ),
    sourceReferences: toSourceReferences(references),
    referenceCount: references.length,
    languages: uniqueSorted(references.map((r) => r.language), 20),
    detectionMethods: uniqueSorted(references.map((r) => r.detectionMethod), 20),
    environments: uniqueSorted(usageSummary?.environments.map((e) => e.name) ?? [], 50),
    usageSummary,
    evidenceItems: result.evidence.slice(0, 60).map((e) => ({
      kind: e.kind,
      label: e.label.slice(0, 300),
      value: typeof e.value === "string" ? e.value.slice(0, 300) : e.value,
    })),
    safetyBlockers: result.safetyBlockers.slice(0, 20),
    permanentState: result.permanentState,
    lastDetectedAt: references.length ? (context.detectedAt ?? null) : null,
    aiSummary: context.aiSummary ?? null,
    aiAnalysis: context.aiAnalysis ?? null,
  };
}
