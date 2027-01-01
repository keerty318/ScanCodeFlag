import type { Repositories } from "@/domain/data/repositories";
import type { HealthClassification } from "@/domain/analysis/types";
import {
  binaryMetrics,
  confusionMatrix,
  countBinary,
  durationStats,
  type BinaryMetrics,
  type ConfusionMatrix,
  type DurationStats,
} from "@/domain/evaluation/metrics";
import { legacyDemoRepositoryIds } from "@/domain/legacy/demo-records";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { CLEANUP_ELIGIBLE, type Finding, type FindingStatus } from "@/domain/models/finding";

export const NOT_ANALYSED = "not_analysed";
const STALE = new Set<string>(CLEANUP_ELIGIBLE);

// ------------------------------------------------------------------ benchmark (answer key)

/**
 * Offline benchmark: compares scan predictions with a labelled answer key.
 * Used by automated tests on fixture repositories; real repositories have no
 * answer key, so the app uses the review-based evaluation below instead.
 */
export interface GroundTruthFlag {
  key: string;
  expected: HealthClassification;
  inCode: boolean;
}

export interface PredictedFlag {
  flagKey: string;
  classification: HealthClassification | null;
  references: number;
}

export interface FlagEvaluation {
  key: string;
  expected: HealthClassification;
  predicted: HealthClassification | typeof NOT_ANALYSED;
  correct: boolean;
  expectedStale: boolean;
  predictedStale: boolean;
  /** Stale-detection outcome for this flag. */
  outcome: "TP" | "FP" | "FN" | "TN";
  expectedInCode: boolean;
  detectedInCode: boolean;
  references: number;
}

export interface EvaluationResult {
  /** Ground-truth flags that should be cleaned up. */
  knownStale: number;
  stale: BinaryMetrics;
  classification: ConfusionMatrix<HealthClassification>;
  detection: BinaryMetrics & { unexpected: string[] };
  flags: FlagEvaluation[];
}

export function evaluatePredictions(groundTruth: readonly GroundTruthFlag[], predictions: readonly PredictedFlag[]): EvaluationResult {
  const byKey = new Map(predictions.map((p) => [p.flagKey, p]));
  const flags: FlagEvaluation[] = groundTruth.map((g) => {
    const p = byKey.get(g.key);
    const predicted = p?.classification ?? NOT_ANALYSED;
    const expectedStale = STALE.has(g.expected);
    const predictedStale = STALE.has(predicted);
    return {
      key: g.key,
      expected: g.expected,
      predicted,
      correct: predicted === g.expected,
      expectedStale,
      predictedStale,
      outcome: expectedStale ? (predictedStale ? "TP" : "FN") : predictedStale ? "FP" : "TN",
      expectedInCode: g.inCode,
      detectedInCode: (p?.references ?? 0) > 0,
      references: p?.references ?? 0,
    };
  });

  const truthKeys = new Set(groundTruth.map((g) => g.key));
  const unexpected = predictions.filter((p) => !truthKeys.has(p.flagKey) && p.references > 0).map((p) => p.flagKey).sort();
  const detection = binaryMetrics(
    countBinary([
      ...flags.map((f) => ({ actual: f.expectedInCode, predicted: f.detectedInCode })),
      // Detected flags the answer key doesn't contain are false positives.
      ...unexpected.map(() => ({ actual: false, predicted: true })),
    ]),
  );

  return {
    knownStale: flags.filter((f) => f.expectedStale).length,
    stale: binaryMetrics(countBinary(flags.map((f) => ({ actual: f.expectedStale, predicted: f.predictedStale })))),
    classification: confusionMatrix(HEALTH_CLASSIFICATIONS, flags.map((f) => ({ actual: f.expected, predicted: f.predicted }))),
    detection: { ...detection, unexpected },
    flags,
  };
}

// ------------------------------------------------------------------ review-based (real data)

/**
 * Accuracy of the deterministic analysis on real findings, judged by the
 * people who reviewed them. Only human decisions count as labels:
 *   - a classification override: the reviewer's class is the true class;
 *   - marked reviewed / approved / resolved without an override: the
 *     reviewer accepted the analysis's class;
 *   - rejected without an override: "don't clean this up", i.e. not stale
 *     (true class unknown, so it counts for stale detection only).
 * Open, snoozed and ignored findings carry no verdict and are excluded.
 *
 * Recall can't be measured: flags nobody reviewed, and stale flags the scan
 * never reported, are unknown. Reviewer corrections from a non-stale class to
 * a stale one are reported as known misses instead.
 */

const CONFIRMING: ReadonlySet<FindingStatus> = new Set(["reviewed", "approved", "resolved"]);

export type ReviewVerdict = "confirmed" | "corrected" | "rejected";

export interface ReviewInput {
  findingId: string;
  flagKey: string;
  repositoryId: string;
  status: FindingStatus;
  /** The deterministic classification. */
  predicted: HealthClassification;
  /** The reviewer's classification, when they changed it. */
  override: HealthClassification | null;
  reviewedAt: Date | null;
}

export interface ReviewedFinding extends ReviewInput {
  verdict: ReviewVerdict;
  /** The human label; null when only "not stale" is known (rejected). */
  actual: HealthClassification | null;
  predictedStale: boolean;
  actualStale: boolean;
  outcome: "TP" | "FP" | "FN" | "TN";
}

export interface ReviewEvaluation {
  /** Real findings considered (excluding legacy demo data). */
  totalFindings: number;
  reviewed: ReviewedFinding[];
  unreviewed: number;
  confirmed: number;
  corrected: number;
  rejected: number;
  /** Stale detection on reviewed findings. Precision is meaningful; recall is not (see above). */
  stale: { tp: number; fp: number; tn: number; knownMisses: number; precision: number | null };
  /** Exact classification agreement where the reviewer's class is known. */
  classification: ConfusionMatrix<HealthClassification>;
}

export function verdictFor(input: ReviewInput): Omit<ReviewedFinding, keyof ReviewInput> | null {
  const predictedStale = STALE.has(input.predicted);
  let verdict: ReviewVerdict;
  let actual: HealthClassification | null;
  let actualStale: boolean;
  if (input.override && input.override !== input.predicted) {
    verdict = "corrected";
    actual = input.override;
    actualStale = STALE.has(actual);
  } else if (CONFIRMING.has(input.status)) {
    verdict = "confirmed";
    actual = input.predicted;
    actualStale = predictedStale;
  } else if (input.status === "rejected") {
    verdict = "rejected";
    actual = null;
    actualStale = false;
  } else {
    return null;
  }
  const outcome = actualStale ? (predictedStale ? "TP" : "FN") : predictedStale ? "FP" : "TN";
  return { verdict, actual, predictedStale, actualStale, outcome };
}

export function evaluateReviews(inputs: readonly ReviewInput[]): ReviewEvaluation {
  const reviewed: ReviewedFinding[] = [];
  for (const input of inputs) {
    const v = verdictFor(input);
    if (v) reviewed.push({ ...input, ...v });
  }
  const count = (o: ReviewedFinding["outcome"]) => reviewed.filter((r) => r.outcome === o).length;
  const tp = count("TP");
  const fp = count("FP");
  const labelled = reviewed.filter((r): r is ReviewedFinding & { actual: HealthClassification } => r.actual !== null);
  return {
    totalFindings: inputs.length,
    reviewed: [...reviewed].sort((a, b) => (b.reviewedAt?.getTime() ?? 0) - (a.reviewedAt?.getTime() ?? 0)),
    unreviewed: inputs.length - reviewed.length,
    confirmed: reviewed.filter((r) => r.verdict === "confirmed").length,
    corrected: reviewed.filter((r) => r.verdict === "corrected").length,
    rejected: reviewed.filter((r) => r.verdict === "rejected").length,
    stale: { tp, fp, tn: count("TN"), knownMisses: count("FN"), precision: tp + fp ? tp / (tp + fp) : null },
    classification: confusionMatrix(HEALTH_CLASSIFICATIONS, labelled.map((r) => ({ actual: r.actual, predicted: r.predicted }))),
  };
}

export function reviewInputFor(id: string, f: Pick<Finding, "flagKey" | "repositoryId" | "status" | "healthClassification" | "classificationOverride" | "statusChangedAt">): ReviewInput {
  return {
    findingId: id,
    flagKey: f.flagKey,
    repositoryId: f.repositoryId,
    status: f.status,
    predicted: f.healthClassification,
    override: f.classificationOverride?.classification ?? null,
    reviewedAt: f.classificationOverride?.at ?? f.statusChangedAt ?? null,
  };
}

export interface ScanDurationPoint {
  scanId: string;
  repositoryId: string;
  completedAt: Date | null;
  durationMs: number | null;
}

export interface EvaluationReport extends ReviewEvaluation {
  /** Findings beyond the read cap aren't included. */
  truncated: boolean;
  /** Completed real scans, newest first (up to 20). */
  scans: ScanDurationPoint[];
  duration: DurationStats;
}

const FINDINGS_CAP = 2000;

export class EvaluationService {
  constructor(private readonly repos: Repositories) {}

  /** Review-based accuracy and scan durations from the organization's real, persisted data. */
  async evaluate(organizationId: string): Promise<EvaluationReport> {
    const [repositories, findings, scans] = await Promise.all([
      this.repos.repositories.listFiltered(organizationId, {}, "name", { limit: 100 }),
      this.repos.findings.listAll(organizationId, { sort: { field: "score", direction: "desc" } }, FINDINGS_CAP),
      this.repos.scans.list(organizationId, { sort: { field: "createdAt", direction: "desc" }, limit: 100 }),
    ]);
    const legacyDemo = legacyDemoRepositoryIds(repositories.items);
    const inputs = findings.items.filter((f) => !legacyDemo.has(f.data.repositoryId)).map((f) => reviewInputFor(f.id, f.data));
    const finished = scans.items
      .filter((s) => !legacyDemo.has(s.data.repositoryId) && (s.data.status === "completed" || s.data.status === "partially_completed"))
      .slice(0, 20)
      .map((s) => ({ scanId: s.id, repositoryId: s.data.repositoryId, completedAt: s.data.completedAt, durationMs: s.data.durationMs }));
    return {
      ...evaluateReviews(inputs),
      truncated: findings.truncated,
      scans: finished,
      duration: durationStats(finished.map((s) => s.durationMs)),
    };
  }
}
