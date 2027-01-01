/**
 * Evaluation metrics. Pure and exact: counts are integers, ratios are computed
 * from them, and any ratio whose denominator is zero is `null` ("undefined"),
 * never a fabricated 0 or 1. Callers display null as "—".
 *
 *   precision = TP / (TP + FP)
 *   recall    = TP / (TP + FN)
 *   F1        = 2 · precision · recall / (precision + recall)
 *   accuracy  = (TP + TN) / (TP + FP + FN + TN)
 */

export interface BinaryCounts {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export interface BinaryMetrics extends BinaryCounts {
  /** Ground-truth positives (TP + FN). */
  positives: number;
  /** Predicted positives (TP + FP). */
  predictedPositives: number;
  total: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  accuracy: number | null;
  specificity: number | null;
}

/** a / b, or null when b is 0. */
export function ratio(a: number, b: number): number | null {
  return b === 0 ? null : a / b;
}

/** Harmonic mean of precision and recall; null when either is undefined or both are 0. */
export function f1Score(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null) return null;
  const sum = precision + recall;
  return sum === 0 ? null : (2 * precision * recall) / sum;
}

function assertCount(name: string, n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`${name} must be a non-negative integer (got ${n}).`);
}

export function binaryMetrics(counts: BinaryCounts): BinaryMetrics {
  for (const [k, v] of Object.entries(counts)) assertCount(k, v);
  const { tp, fp, fn, tn } = counts;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    tp,
    fp,
    fn,
    tn,
    positives: tp + fn,
    predictedPositives: tp + fp,
    total: tp + fp + fn + tn,
    precision,
    recall,
    f1: f1Score(precision, recall),
    accuracy: ratio(tp + tn, tp + fp + fn + tn),
    specificity: ratio(tn, tn + fp),
  };
}

/** Counts a binary outcome over (actual, predicted) pairs. */
export function countBinary(pairs: readonly { actual: boolean; predicted: boolean }[]): BinaryCounts {
  const counts: BinaryCounts = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const { actual, predicted } of pairs) {
    if (actual && predicted) counts.tp++;
    else if (!actual && predicted) counts.fp++;
    else if (actual && !predicted) counts.fn++;
    else counts.tn++;
  }
  return counts;
}

// ---------------------------------------------------------------- multi-class

export interface ClassMetrics {
  label: string;
  /** Ground-truth items of this class. */
  support: number;
  /** Items predicted as this class. */
  predicted: number;
  tp: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

export interface ConfusionMatrix<L extends string> {
  /** Row labels (actual) and column labels (predicted); columns may add extra predicted labels. */
  actualLabels: L[];
  predictedLabels: string[];
  /** matrix[i][j] = items whose actual label is actualLabels[i] and predicted label is predictedLabels[j]. */
  matrix: number[][];
  total: number;
  correct: number;
  accuracy: number | null;
  perClass: ClassMetrics[];
  /** Unweighted mean over classes with a defined value (classes with undefined values are excluded). */
  macro: { precision: number | null; recall: number | null; f1: number | null };
  /** Support-weighted mean over classes with support > 0 and a defined value. */
  weighted: { precision: number | null; recall: number | null; f1: number | null };
}

function mean(values: readonly (number | null)[]): number | null {
  const defined = values.filter((v): v is number => v !== null);
  return defined.length ? defined.reduce((a, b) => a + b, 0) / defined.length : null;
}

function weightedMean(values: readonly { value: number | null; weight: number }[]): number | null {
  const defined = values.filter((v): v is { value: number; weight: number } => v.value !== null && v.weight > 0);
  const totalWeight = defined.reduce((n, v) => n + v.weight, 0);
  return totalWeight === 0 ? null : defined.reduce((n, v) => n + v.value * v.weight, 0) / totalWeight;
}

/**
 * Builds a confusion matrix. `labels` fixes row/column order; predicted labels
 * outside it (e.g. "not analysed") get extra columns so nothing is dropped.
 */
export function confusionMatrix<L extends string>(labels: readonly L[], pairs: readonly { actual: L; predicted: string }[]): ConfusionMatrix<L> {
  const actualLabels = [...labels];
  const extra = [...new Set(pairs.map((p) => p.predicted).filter((p) => !labels.includes(p as L)))].sort();
  const predictedLabels = [...actualLabels, ...extra];
  const matrix = actualLabels.map(() => predictedLabels.map(() => 0));
  for (const { actual, predicted } of pairs) {
    const i = actualLabels.indexOf(actual);
    if (i === -1) throw new RangeError(`Unknown actual label "${actual}".`);
    matrix[i]![predictedLabels.indexOf(predicted)]!++;
  }

  const perClass: ClassMetrics[] = actualLabels.map((label, i) => {
    const tp = matrix[i]![i]!;
    const support = matrix[i]!.reduce((a, b) => a + b, 0);
    const predicted = matrix.reduce((n, row) => n + row[i]!, 0);
    const precision = ratio(tp, predicted);
    const recall = ratio(tp, support);
    return { label, support, predicted, tp, precision, recall, f1: f1Score(precision, recall) };
  });
  const total = pairs.length;
  const correct = actualLabels.reduce((n, _, i) => n + matrix[i]![i]!, 0);
  return {
    actualLabels,
    predictedLabels,
    matrix,
    total,
    correct,
    accuracy: ratio(correct, total),
    perClass,
    macro: {
      precision: mean(perClass.map((c) => c.precision)),
      recall: mean(perClass.map((c) => c.recall)),
      f1: mean(perClass.map((c) => c.f1)),
    },
    weighted: {
      precision: weightedMean(perClass.map((c) => ({ value: c.precision, weight: c.support }))),
      recall: weightedMean(perClass.map((c) => ({ value: c.recall, weight: c.support }))),
      f1: weightedMean(perClass.map((c) => ({ value: c.f1, weight: c.support }))),
    },
  };
}

// ---------------------------------------------------------------- durations

export interface DurationStats {
  count: number;
  meanMs: number | null;
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

/** Statistics over measured durations; unmeasured (null) values are excluded, not treated as 0. */
export function durationStats(values: readonly (number | null)[]): DurationStats {
  const xs = values.filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!xs.length) return { count: 0, meanMs: null, medianMs: null, minMs: null, maxMs: null };
  const mid = Math.floor(xs.length / 2);
  return {
    count: xs.length,
    meanMs: xs.reduce((a, b) => a + b, 0) / xs.length,
    medianMs: xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2,
    minMs: xs[0]!,
    maxMs: xs[xs.length - 1]!,
  };
}

/** "0.917" → "91.7%"; null → "—". */
export function formatRatio(value: number | null, digits = 1): string {
  return value === null ? "—" : `${(value * 100).toFixed(digits)}%`;
}
