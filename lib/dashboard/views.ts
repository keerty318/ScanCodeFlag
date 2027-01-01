import type { FilterableRow, HealthClassification } from "@/domain/dashboard/filters";
import type { RecommendedAction } from "@/domain/analysis/types";
import type { FeatureFlag } from "@/domain/models/feature-flag";
import { effectiveClassification, type AiAnalysis, type Finding, type FindingStatus } from "@/domain/models/finding";

/**
 * Serializable rows for /flags, /findings and the dashboard (ISO dates), built
 * on the server and passed to client components. Both implement FilterableRow.
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export interface FlagRow extends FilterableRow {
  id: string;
  name: string;
  owner: string | null;
  status: undefined;
  lifecycle: FeatureFlag["status"];
  flagType: FeatureFlag["classification"];
  confidence: number;
  evaluationCount: number;
  lastSeenAt: string | null;
}

export function toFlagRow(id: string, f: FeatureFlag): FlagRow {
  return {
    id,
    key: f.key,
    name: f.name,
    owner: f.owner?.team ?? f.owner?.email ?? null,
    status: undefined,
    lifecycle: f.status,
    flagType: f.classification,
    repositoryIds: f.repositoryIds,
    branches: f.branches,
    environments: f.environments,
    classification: f.healthClassification,
    risk: f.risk,
    score: f.score,
    confidence: f.confidence,
    lastUsageDate: iso(f.lastUsageDate),
    languages: f.languages,
    detectionMethods: f.detectionMethods,
    referenceCount: f.referenceCount,
    evaluationCount: f.evaluationCount,
    lastScanAt: iso(f.lastAnalyzedAt),
    lastSeenAt: iso(f.lastSeenAt),
  };
}

export interface FindingRow extends FilterableRow {
  id: string;
  flagId: string;
  repositoryId: string;
  repositoryName: string;
  branch: string;
  deterministicClassification: HealthClassification;
  overridden: boolean;
  status: FindingStatus;
  snoozedUntil: string | null;
  confidence: number;
  recommendedAction: RecommendedAction;
  evaluationCount: number | null;
  lastDetectedAt: string | null;
}

export function toFindingRow(id: string, f: Finding, repositoryName: string): FindingRow {
  return {
    id,
    key: f.flagKey,
    flagId: f.flagId,
    repositoryId: f.repositoryId,
    repositoryName,
    branch: f.branch,
    repositoryIds: [f.repositoryId],
    branches: [f.branch],
    environments: f.environments,
    classification: effectiveClassification(f),
    deterministicClassification: f.healthClassification,
    overridden: f.classificationOverride !== null,
    risk: f.risk,
    score: f.score,
    confidence: f.confidence,
    status: f.status,
    snoozedUntil: iso(f.snoozedUntil),
    lastUsageDate: iso(f.lastUsageDate),
    languages: f.languages,
    detectionMethods: f.detectionMethods,
    referenceCount: f.referenceCount,
    lastScanAt: iso(f.lastDetectedAt ?? f.updatedAt),
    lastDetectedAt: iso(f.lastDetectedAt),
    recommendedAction: f.recommendedAction,
    evaluationCount: f.usageSummary?.evaluationCount ?? null,
  };
}

export type AiAnalysisView = Omit<AiAnalysis, "analyzedAt"> & { analyzedAt: string };

/** Everything the finding detail page renders (dates as ISO strings). */
export interface FindingDetailView extends FindingRow {
  type: Finding["type"];
  cleanupSafety: Finding["classification"];
  explanation: string;
  reasonCodes: string[];
  requiresManualReview: boolean;
  automaticCleanupSafe: boolean;
  safetyBlockers: string[];
  scoreBreakdown: { name: string; score: number; weight: number; contribution: number; available: boolean }[];
  evidenceItems: Finding["evidenceItems"];
  sourceReferences: Finding["sourceReferences"];
  usageSummary: {
    windowDays: number;
    evaluationCount: number;
    enabledEvaluations: number;
    lastEvaluatedAt: string | null;
    environments: { name: string; evaluations: number; enabledEvaluations: number; lastEvaluatedAt: string | null }[];
  } | null;
  permanentState: Finding["permanentState"];
  aiSummary: string | null;
  aiAnalysis: AiAnalysisView | null;
  statusReason: string | null;
  statusChangedAt: string | null;
  classificationOverride: { classification: HealthClassification; reason: string; by: string; at: string } | null;
  cleanupDecision: { decision: "approved" | "rejected"; reason: string | null; by: string; at: string } | null;
  scanId: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toFindingDetail(id: string, f: Finding, repositoryName: string): FindingDetailView {
  return {
    ...toFindingRow(id, f, repositoryName),
    type: f.type,
    cleanupSafety: f.classification,
    explanation: f.explanation,
    reasonCodes: f.reasonCodes,
    requiresManualReview: f.requiresManualReview,
    automaticCleanupSafe: f.automaticCleanupSafe,
    safetyBlockers: f.safetyBlockers,
    scoreBreakdown: Object.entries(f.scoreBreakdown).map(([name, c]) => ({ name, ...c })),
    evidenceItems: f.evidenceItems,
    sourceReferences: f.sourceReferences,
    usageSummary: f.usageSummary && {
      windowDays: f.usageSummary.windowDays,
      evaluationCount: f.usageSummary.evaluationCount,
      enabledEvaluations: f.usageSummary.enabledEvaluations,
      lastEvaluatedAt: iso(f.usageSummary.lastEvaluatedAt),
      environments: f.usageSummary.environments.map((e) => ({ ...e, lastEvaluatedAt: iso(e.lastEvaluatedAt) })),
    },
    permanentState: f.permanentState,
    aiSummary: f.aiSummary,
    aiAnalysis: f.aiAnalysis && { ...f.aiAnalysis, analyzedAt: f.aiAnalysis.analyzedAt.toISOString() },
    statusReason: f.statusReason,
    statusChangedAt: iso(f.statusChangedAt),
    classificationOverride: f.classificationOverride && { ...f.classificationOverride, at: f.classificationOverride.at.toISOString() },
    cleanupDecision: f.cleanupDecision && { ...f.cleanupDecision, at: f.cleanupDecision.at.toISOString() },
    scanId: f.scanId,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}

export interface CommentView {
  id: string;
  authorUid: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}
