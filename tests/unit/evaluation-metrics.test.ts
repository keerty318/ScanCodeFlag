// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  NOT_ANALYSED,
  evaluatePredictions,
  type GroundTruthFlag,
  type PredictedFlag,
} from "@/domain/evaluation/evaluation";
import {
  binaryMetrics,
  confusionMatrix,
  countBinary,
  durationStats,
  f1Score,
  formatRatio,
  ratio,
} from "@/domain/evaluation/metrics";

// Exact comparison for hand-computed fractions.
const close = (value: number | null, expected: number) => {
  expect(value).not.toBeNull();
  expect(value!).toBeCloseTo(expected, 12);
};

describe("ratio and F1", () => {
  it("divides, and returns null (undefined) for a zero denominator instead of inventing a value", () => {
    expect(ratio(3, 4)).toBe(0.75);
    expect(ratio(0, 5)).toBe(0);
    expect(ratio(0, 0)).toBeNull();
    expect(ratio(5, 0)).toBeNull();
  });

  it("computes the harmonic mean", () => {
    close(f1Score(0.5, 1), 2 / 3);
    close(f1Score(0.8, 0.6), (2 * 0.8 * 0.6) / 1.4);
    expect(f1Score(1, 1)).toBe(1);
    expect(f1Score(0, 0)).toBeNull(); // 0/0
    expect(f1Score(0, 1)).toBe(0);
    expect(f1Score(null, 1)).toBeNull();
    expect(f1Score(0.5, null)).toBeNull();
  });
});

describe("binaryMetrics", () => {
  it("matches hand-computed values (TP 6, FP 2, FN 3, TN 9)", () => {
    const m = binaryMetrics({ tp: 6, fp: 2, fn: 3, tn: 9 });
    expect(m).toMatchObject({ positives: 9, predictedPositives: 8, total: 20 });
    close(m.precision, 6 / 8);
    close(m.recall, 6 / 9);
    close(m.f1, (2 * (6 / 8) * (6 / 9)) / (6 / 8 + 6 / 9)); // = 12/17
    close(m.f1, 12 / 17);
    close(m.accuracy, 15 / 20);
    close(m.specificity, 9 / 11);
  });

  it("equals 2TP / (2TP + FP + FN) for F1", () => {
    for (const c of [
      { tp: 1, fp: 0, fn: 0, tn: 0 },
      { tp: 4, fp: 1, fn: 2, tn: 7 },
      { tp: 10, fp: 5, fn: 0, tn: 1 },
      { tp: 3, fp: 3, fn: 3, tn: 3 },
    ]) {
      close(binaryMetrics(c).f1, (2 * c.tp) / (2 * c.tp + c.fp + c.fn));
    }
  });

  it("reports undefined metrics when nothing was predicted or nothing is positive", () => {
    const none = binaryMetrics({ tp: 0, fp: 0, fn: 4, tn: 6 });
    expect(none.precision).toBeNull(); // no predicted positives
    expect(none.recall).toBe(0);
    expect(none.f1).toBeNull();
    const noPositives = binaryMetrics({ tp: 0, fp: 2, fn: 0, tn: 8 });
    expect(noPositives.recall).toBeNull(); // no actual positives
    expect(noPositives.precision).toBe(0);
    const empty = binaryMetrics({ tp: 0, fp: 0, fn: 0, tn: 0 });
    expect(empty).toMatchObject({
      precision: null,
      recall: null,
      f1: null,
      accuracy: null,
      specificity: null,
      total: 0,
    });
  });

  it("perfect predictions score 1 everywhere", () => {
    expect(binaryMetrics({ tp: 5, fp: 0, fn: 0, tn: 5 })).toMatchObject({
      precision: 1,
      recall: 1,
      f1: 1,
      accuracy: 1,
      specificity: 1,
    });
  });

  it("rejects impossible counts", () => {
    expect(() => binaryMetrics({ tp: -1, fp: 0, fn: 0, tn: 0 })).toThrow(RangeError);
    expect(() => binaryMetrics({ tp: 1.5, fp: 0, fn: 0, tn: 0 })).toThrow(RangeError);
  });

  it("counts outcomes from pairs", () => {
    const pairs = [
      { actual: true, predicted: true },
      { actual: true, predicted: true },
      { actual: true, predicted: false },
      { actual: false, predicted: true },
      { actual: false, predicted: false },
    ];
    expect(countBinary(pairs)).toEqual({ tp: 2, fn: 1, fp: 1, tn: 1 });
    expect(countBinary([])).toEqual({ tp: 0, fp: 0, fn: 0, tn: 0 });
  });
});

describe("confusionMatrix", () => {
  const labels = ["a", "b", "c"] as const;
  // actual → predicted
  const pairs = [
    { actual: "a", predicted: "a" },
    { actual: "a", predicted: "a" },
    { actual: "a", predicted: "b" },
    { actual: "b", predicted: "b" },
    { actual: "b", predicted: "c" },
    { actual: "c", predicted: "c" },
    { actual: "c", predicted: "c" },
    { actual: "c", predicted: "c" },
    { actual: "c", predicted: "a" },
  ] as const;

  it("places every pair in the right cell and sums correctly", () => {
    const m = confusionMatrix(labels, pairs);
    expect(m.predictedLabels).toEqual(["a", "b", "c"]);
    expect(m.matrix).toEqual([
      [2, 1, 0],
      [0, 1, 1],
      [1, 0, 3],
    ]);
    expect(m.total).toBe(9);
    expect(m.correct).toBe(6);
    close(m.accuracy, 6 / 9);
    expect(m.matrix.flat().reduce((x, y) => x + y, 0)).toBe(m.total);
  });

  it("computes per-class, macro and weighted metrics by hand", () => {
    const m = confusionMatrix(labels, pairs);
    const [a, b, c] = m.perClass;
    expect(a).toMatchObject({ label: "a", tp: 2, support: 3, predicted: 3 });
    close(a!.precision, 2 / 3);
    close(a!.recall, 2 / 3);
    close(a!.f1, 2 / 3);
    expect(b).toMatchObject({ tp: 1, support: 2, predicted: 2 });
    close(b!.precision, 1 / 2);
    close(b!.recall, 1 / 2);
    expect(c).toMatchObject({ tp: 3, support: 4, predicted: 4 });
    close(c!.precision, 3 / 4);
    close(c!.recall, 3 / 4);
    close(m.macro.precision, (2 / 3 + 1 / 2 + 3 / 4) / 3);
    close(m.macro.f1, (2 / 3 + 1 / 2 + 3 / 4) / 3);
    close(m.weighted.recall, (3 * (2 / 3) + 2 * (1 / 2) + 4 * (3 / 4)) / 9); // = micro recall = accuracy
    close(m.weighted.recall, m.accuracy!);
  });

  it("adds columns for predictions outside the label set and keeps them as errors", () => {
    const m = confusionMatrix(
      ["x", "y"],
      [
        { actual: "x", predicted: "x" },
        { actual: "y", predicted: "not_analysed" },
      ],
    );
    expect(m.predictedLabels).toEqual(["x", "y", "not_analysed"]);
    expect(m.matrix).toEqual([
      [1, 0, 0],
      [0, 0, 1],
    ]);
    const y = m.perClass[1]!;
    expect(y).toMatchObject({
      support: 1,
      predicted: 0,
      tp: 0,
      precision: null,
      recall: 0,
      f1: null,
    });
    // Undefined per-class values are excluded from averages, not counted as 0.
    close(m.macro.precision, 1);
    close(m.macro.recall, (1 + 0) / 2);
  });

  it("handles empty input and classes with no support", () => {
    const empty = confusionMatrix(["x"], []);
    expect(empty).toMatchObject({
      total: 0,
      correct: 0,
      accuracy: null,
      macro: { precision: null, recall: null, f1: null },
    });
    const unseen = confusionMatrix(["x", "z"], [{ actual: "x", predicted: "x" }]);
    expect(unseen.perClass[1]).toMatchObject({ support: 0, precision: null, recall: null });
    close(unseen.weighted.recall, 1);
    expect(() => confusionMatrix(["x"], [{ actual: "q" as "x", predicted: "x" }])).toThrow(
      RangeError,
    );
  });
});

describe("durationStats", () => {
  it("computes mean, median, min and max of measured durations only", () => {
    expect(durationStats([4000, 1000, null, 3000, 2000])).toEqual({
      count: 4,
      meanMs: 2500,
      medianMs: 2500,
      minMs: 1000,
      maxMs: 4000,
    });
    expect(durationStats([5, 1, 9])).toMatchObject({ meanMs: 5, medianMs: 5 });
    expect(durationStats([null, null])).toEqual({
      count: 0,
      meanMs: null,
      medianMs: null,
      minMs: null,
      maxMs: null,
    });
    expect(durationStats([-1, Number.NaN, 10])).toMatchObject({ count: 1, meanMs: 10 });
  });

  it("formats ratios and undefined values", () => {
    expect(formatRatio(0.9166666)).toBe("91.7%");
    expect(formatRatio(1)).toBe("100.0%");
    expect(formatRatio(null)).toBe("—");
  });
});

describe("evaluatePredictions against an answer key (benchmark)", () => {
  // A small labelled benchmark: the true class of each flag and whether it is in code.
  const truth: GroundTruthFlag[] = [
    { key: "new_checkout", expected: "possibly_stale", inCode: true },
    { key: "old_banner", expected: "abandoned", inCode: true },
    { key: "unused_toggle", expected: "unused", inCode: false },
    { key: "kill_switch", expected: "possibly_stale", inCode: true },
    { key: "dark_mode", expected: "active", inCode: true },
    { key: "search_v2", expected: "active", inCode: true },
    { key: "payments_api", expected: "high_risk", inCode: true },
    { key: "beta_onboarding", expected: "unknown", inCode: true },
  ];
  const perfect: PredictedFlag[] = truth.map((f) => ({
    flagKey: f.key,
    classification: f.expected,
    references: f.inCode ? 1 : 0,
  }));

  it("scores perfect predictions as 100%", () => {
    const r = evaluatePredictions(truth, perfect);
    const knownStale = truth.filter((f) =>
      ["possibly_stale", "abandoned", "unused"].includes(f.expected),
    ).length;
    expect(r.knownStale).toBe(knownStale);
    expect(r.stale).toMatchObject({
      tp: knownStale,
      fp: 0,
      fn: 0,
      tn: truth.length - knownStale,
      precision: 1,
      recall: 1,
      f1: 1,
    });
    expect(r.classification).toMatchObject({ correct: truth.length, accuracy: 1 });
    expect(r.detection).toMatchObject({
      tp: truth.filter((f) => f.inCode).length,
      fp: 0,
      fn: 0,
      tn: truth.filter((f) => !f.inCode).length,
      unexpected: [],
    });
  });

  it("counts false positives, false negatives and missing analyses exactly", () => {
    const predictions = perfect
      .map((p) => {
        if (p.flagKey === "dark_mode")
          return { ...p, classification: "possibly_stale" as const }; // active → stale: FP
        if (p.flagKey === "old_banner") return { ...p, classification: "active" as const }; // abandoned → active: FN
        if (p.flagKey === "new_checkout")
          return { ...p, classification: "abandoned" as const }; // stale → stale (wrong class, still TP)
        return p;
      })
      .filter((p) => p.flagKey !== "unused_toggle"); // not analysed: FN
    predictions.push({ flagKey: "mystery", classification: "unknown", references: 2 }); // detected, not in ground truth

    const r = evaluatePredictions(truth, predictions);
    const knownStale = r.knownStale;
    expect(r.stale).toMatchObject({ tp: knownStale - 2, fp: 1, fn: 2 });
    close(r.stale.precision, (knownStale - 2) / (knownStale - 1));
    close(r.stale.recall, (knownStale - 2) / knownStale);
    expect(r.flags.find((f) => f.key === "unused_toggle")).toMatchObject({
      predicted: NOT_ANALYSED,
      outcome: "FN",
      correct: false,
    });
    expect(r.flags.find((f) => f.key === "dark_mode")!.outcome).toBe("FP");
    expect(r.flags.find((f) => f.key === "new_checkout")).toMatchObject({
      outcome: "TP",
      correct: false,
    });
    expect(r.classification.correct).toBe(truth.length - 4);
    expect(r.classification.predictedLabels).toContain(NOT_ANALYSED);
    // Unexpected detection is a detection false positive.
    expect(r.detection).toMatchObject({ fp: 1, unexpected: ["mystery"] });
  });

  it("counts code-detection misses", () => {
    const predictions = perfect.map((p) =>
      p.flagKey === "search_v2" ? { ...p, references: 0 } : p,
    );
    const r = evaluatePredictions(truth, predictions);
    expect(r.detection).toMatchObject({ fn: 1, fp: 0 });
    close(
      r.detection.recall,
      (truth.filter((f) => f.inCode).length - 1) / truth.filter((f) => f.inCode).length,
    );
  });
});
