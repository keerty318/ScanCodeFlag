import { describe, expect, it } from "vitest";
import {
  AnalysisConfigError,
  DEFAULT_ANALYSIS_CONFIG,
  analyzeFlag,
  applyAiEnrichment,
  normalizeWeights,
  resolveAnalysisConfig,
  type AnalysisConfig,
  type FlagSignals,
  type HealthResult,
} from "@/domain/analysis";
import {
  ageComponent,
  codeComplexityComponent,
  inactivityComponent,
  lowUsageComponent,
  permanentStateComponent,
  repositoryActivityComponent,
} from "@/domain/analysis/components";
import { DEFAULT_SETTINGS, analysisSettingsSchema } from "@/domain/models";

const NOW = new Date("2026-06-01T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000);
const C = DEFAULT_ANALYSIS_CONFIG;

type Overrides = Partial<Omit<FlagSignals, "code" | "usage">> & {
  code?: Partial<NonNullable<FlagSignals["code"]>> | null;
  usage?: Partial<NonNullable<FlagSignals["usage"]>> | null;
};

/** Baseline: a young, heavily used, mixed-value release flag in an active repo → Active. */
function signals(o: Overrides = {}): FlagSignals {
  const base: FlagSignals = {
    flagKey: "checkout.v2",
    flagType: "release",
    ownerKnown: true,
    createdAt: daysAgo(20),
    code: {
      lastScannedAt: NOW,
      lastReferencedAt: NOW,
      references: [
        {
          sourceFile: "src/a.ts",
          lineNumber: 10,
          repositoryId: "r1",
          branch: "main",
          negated: false,
          conditional: true,
          fallbackValue: false,
        },
        {
          sourceFile: "src/a.ts",
          lineNumber: 40,
          repositoryId: "r1",
          branch: "main",
          negated: false,
          conditional: true,
          fallbackValue: false,
        },
      ],
      trackedBranches: ["main"],
      defaultBranches: ["main"],
    },
    usage: {
      windowDays: 30,
      lastEvaluatedAt: daysAgo(1),
      environments: [
        {
          name: "production",
          evaluations: 60_000,
          enabledEvaluations: 30_000,
          lastEvaluatedAt: daysAgo(1),
        },
        {
          name: "staging",
          evaluations: 1_000,
          enabledEvaluations: 500,
          lastEvaluatedAt: daysAgo(2),
        },
      ],
    },
    repository: { lastCommitAt: daysAgo(2), commitsLast90Days: 40, archived: false },
    openReferences: { issues: 0, pullRequests: 0 },
  };
  const { code, usage, ...rest } = o;
  return {
    ...base,
    ...rest,
    code: code === null ? null : code ? { ...base.code!, ...code } : base.code,
    usage: usage === null ? null : usage ? { ...base.usage!, ...usage } : base.usage,
  };
}

const prodOnly = (evaluations: number, enabled: number, last: Date | null = daysAgo(1)) => [
  { name: "production", evaluations, enabledEvaluations: enabled, lastEvaluatedAt: last },
];

/** An old flag nobody evaluates any more, with one reference and a known fallback → Abandoned, safe. */
function abandoned(o: Overrides = {}) {
  return signals({
    createdAt: daysAgo(400),
    code: {
      references: [
        {
          sourceFile: "src/old.ts",
          lineNumber: 7,
          repositoryId: "r1",
          branch: "main",
          negated: false,
          conditional: true,
          fallbackValue: false,
        },
      ],
    },
    usage: {
      lastEvaluatedAt: null,
      environments: [
        { name: "production", evaluations: 0, enabledEvaluations: 0, lastEvaluatedAt: null },
      ],
    },
    repository: { lastCommitAt: daysAgo(300), commitsLast90Days: 0, archived: false },
    ...o,
  });
}

const analyze = (s: FlagSignals, config: AnalysisConfig = C) =>
  analyzeFlag(s, { now: NOW, config });
const config = (patch: Partial<typeof DEFAULT_SETTINGS.analysis>, staleAfterDays = 30) =>
  resolveAnalysisConfig({ ...DEFAULT_SETTINGS.analysis, ...patch }, { staleAfterDays });
const onlyInactivity = {
  weights: {
    age: 0,
    inactivity: 1,
    permanentState: 0,
    lowUsage: 0,
    codeComplexity: 0,
    repositoryActivity: 0,
  },
};

// ================================================================ configuration

describe("configuration", () => {
  it("defaults implement the specified formula weights", () => {
    expect(C.weights).toEqual({
      age: 0.25,
      inactivity: 0.3,
      permanentState: 0.15,
      lowUsage: 0.15,
      codeComplexity: 0.1,
      repositoryActivity: 0.05,
    });
    expect(Object.values(C.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(analysisSettingsSchema.safeParse(DEFAULT_SETTINGS.analysis).success).toBe(true);
  });

  it("normalises relative weights per organization", () => {
    const w = normalizeWeights({
      age: 1,
      inactivity: 1,
      permanentState: 1,
      lowUsage: 1,
      codeComplexity: 1,
      repositoryActivity: 1,
    });
    for (const v of Object.values(w)) expect(v).toBeCloseTo(1 / 6, 10);
  });

  it("rejects invalid configurations", () => {
    expect(() =>
      normalizeWeights({
        age: 0,
        inactivity: 0,
        permanentState: 0,
        lowUsage: 0,
        codeComplexity: 0,
        repositoryActivity: 0,
      }),
    ).toThrow(AnalysisConfigError);
    expect(() =>
      normalizeWeights({
        age: -1,
        inactivity: 1,
        permanentState: 0,
        lowUsage: 0,
        codeComplexity: 0,
        repositoryActivity: 0,
      }),
    ).toThrow(AnalysisConfigError);
    expect(() => config({ possiblyStaleScore: 75, abandonedScore: 75 })).toThrow(
      /below the Abandoned threshold/,
    );
    expect(() => config({ abandonedAfterDays: 20 }, 30)).toThrow(/at least the staleAfterDays/);
    expect(() => config({ weights: { ...DEFAULT_SETTINGS.analysis.weights, age: 2 } })).toThrow(
      AnalysisConfigError,
    );
  });
});

// ================================================================ formula & components

describe("staleness formula", () => {
  it("is the weighted sum of the six components (rounded)", () => {
    const s = signals({
      createdAt: daysAgo(73), // age 20
      usage: {
        windowDays: 30,
        lastEvaluatedAt: daysAgo(15),
        environments: prodOnly(1_000, 745, daysAgo(15)),
      }, // inactivity 25, permanent 50
      repository: { lastCommitAt: daysAgo(10), commitsLast90Days: 12, archived: false }, // activity 0
    });
    const r = analyze(s);
    const lowUsage = 100 * (1 - Math.log10(1 + 1000 / 30) / Math.log10(1 + 1000));
    const complexity = 2 * 8;
    const expected =
      0.25 * 20 + 0.3 * 25 + 0.15 * 50 + 0.15 * lowUsage + 0.1 * complexity + 0.05 * 0;
    expect(r.score).toBe(Math.round(expected));
    const byName = Object.fromEntries(r.breakdown.map((b) => [b.name, b]));
    expect(byName.age!.score).toBe(20);
    expect(byName.inactivity!.score).toBe(25);
    expect(byName.permanentState!.score).toBe(50);
    expect(byName.codeComplexity!.score).toBe(16);
    expect(byName.repositoryActivity!.score).toBe(0);
    expect(r.breakdown.reduce((sum, b) => sum + b.contribution, 0)).toBeCloseTo(expected, 1);
  });

  it("uses organization weights", () => {
    const s = signals({ usage: { lastEvaluatedAt: daysAgo(30) } });
    expect(analyze(s, config(onlyInactivity)).score).toBe(50);
  });

  it("redistributes weight away from missing signals instead of guessing", () => {
    const r = analyze(signals({ repository: null, createdAt: null }));
    const missing = r.breakdown.filter((b) => !b.available).map((b) => b.name);
    expect(missing.sort()).toEqual(["age", "repositoryActivity"]);
    for (const b of r.breakdown.filter((x) => !x.available)) expect(b.contribution).toBe(0);
    expect(r.confidence).toBe(0.76); // 0.2 + 0.8 × (1 − 0.25 − 0.05)
  });
});

describe("component boundaries", () => {
  it("age: 0 at creation, 100 at maxAgeDays, clamped, future dates count as 0", () => {
    expect(ageComponent(signals({ createdAt: NOW }), C, NOW).score).toBe(0);
    expect(ageComponent(signals({ createdAt: daysAgo(365) }), C, NOW).score).toBe(100);
    expect(ageComponent(signals({ createdAt: daysAgo(5000) }), C, NOW).score).toBe(100);
    expect(ageComponent(signals({ createdAt: daysAgo(-10) }), C, NOW).score).toBe(0);
    expect(ageComponent(signals({ createdAt: null }), C, NOW).available).toBe(false);
  });

  it("inactivity: 0 → 0, staleAfterDays → 50, 2× → 100, never evaluated → 100", () => {
    const at = (d: number) =>
      inactivityComponent(signals({ usage: { lastEvaluatedAt: daysAgo(d) } }), C, NOW).score;
    expect(at(0)).toBe(0);
    expect(at(30)).toBe(50);
    expect(at(31)).toBeGreaterThan(50);
    expect(at(29)).toBeLessThan(50);
    expect(at(60)).toBe(100);
    expect(at(600)).toBe(100);
    expect(inactivityComponent(signals({ usage: { lastEvaluatedAt: null } }), C, NOW).score).toBe(
      100,
    );
    expect(inactivityComponent(signals({ usage: null }), C, NOW).available).toBe(false);
  });

  it("permanent state: needs minEvaluations; exactly the ratio threshold is permanent", () => {
    const at = (evals: number, enabled: number) =>
      permanentStateComponent(signals({ usage: { environments: prodOnly(evals, enabled) } }), C);
    expect(at(99, 99).available).toBe(false);
    expect(at(100, 100)).toMatchObject({ available: true, score: 100, state: "enabled" });
    expect(at(1000, 990)).toMatchObject({ score: 100, state: "enabled" });
    expect(at(1000, 989).state).toBeNull();
    expect(at(1000, 989).score).toBeLessThan(100);
    expect(at(1000, 500).score).toBe(0);
    expect(at(1000, 5)).toMatchObject({ state: "disabled", score: 100 });
  });

  it("permanent state falls back to all environments when none is production", () => {
    const s = signals({
      usage: {
        environments: [
          {
            name: "staging",
            evaluations: 500,
            enabledEvaluations: 500,
            lastEvaluatedAt: daysAgo(1),
          },
        ],
      },
    });
    expect(permanentStateComponent(s, C)).toMatchObject({ state: "enabled" });
    expect(permanentStateComponent(s, C).detail).toContain("all-environment");
  });

  it("low usage: 0/day → 100, ≥ highUsagePerDay → 0, monotonic in between", () => {
    const at = (evals: number) =>
      lowUsageComponent(
        signals({ usage: { windowDays: 10, environments: prodOnly(evals, evals) } }),
        C,
      ).score;
    expect(at(0)).toBe(100);
    expect(at(10_000)).toBe(0); // 1000/day
    expect(at(100_000)).toBe(0);
    expect(at(10)).toBeGreaterThan(at(100));
    expect(at(100)).toBeGreaterThan(at(1000));
  });

  it("code complexity: 0 references → 0, grows with references/files/negation, capped at 100", () => {
    const ref = (i: number, negated = false) => ({
      sourceFile: `f${i % 3}.ts`,
      lineNumber: i + 1,
      repositoryId: null,
      branch: null,
      negated,
      conditional: true,
      fallbackValue: null,
    });
    expect(codeComplexityComponent(signals({ code: { references: [] } })).score).toBe(0);
    expect(codeComplexityComponent(signals({ code: { references: [ref(0)] } })).score).toBe(8);
    expect(
      codeComplexityComponent(signals({ code: { references: [ref(0, true), ref(1)] } })).score,
    ).toBe(8 * 2 + 6 + 6);
    expect(
      codeComplexityComponent(
        signals({ code: { references: Array.from({ length: 20 }, (_, i) => ref(i)) } }),
      ).score,
    ).toBe(100);
  });

  it("repository activity: ≤30 days → 0, ≥365 → 100, no recent commits ≥ 60, archived → 100", () => {
    const at = (d: number, commits: number | null = 5) =>
      repositoryActivityComponent(
        signals({
          repository: { lastCommitAt: daysAgo(d), commitsLast90Days: commits, archived: false },
        }),
        NOW,
      ).score;
    expect(at(30)).toBe(0);
    expect(at(365)).toBe(100);
    expect(at(1000)).toBe(100);
    expect(at(40, 0)).toBe(60);
    expect(
      repositoryActivityComponent(
        signals({ repository: { lastCommitAt: null, commitsLast90Days: null, archived: true } }),
        NOW,
      ).score,
    ).toBe(100);
    expect(repositoryActivityComponent(signals({ repository: null }), NOW).available).toBe(false);
  });
});

// ================================================================ classification

describe("classification", () => {
  it("Active: young, heavily used, mixed values", () => {
    const r = analyze(signals());
    expect(r).toMatchObject({
      classification: "active",
      recommendedAction: "keep",
      automaticCleanupSafe: false,
      requiresManualReview: false,
    });
    expect(r.reasonCodes).toEqual(
      expect.arrayContaining([
        "CODE_REFERENCES",
        "RECENTLY_EVALUATED",
        "MIXED_VALUES",
        "SCORE_BELOW_STALE",
      ]),
    );
  });

  it("Unknown: no code scan and no usage data", () => {
    const r = analyze(signals({ code: null, usage: null }));
    expect(r).toMatchObject({
      classification: "unknown",
      recommendedAction: "collect_more_data",
      requiresManualReview: true,
      automaticCleanupSafe: false,
    });
    expect(r.reasonCodes[0]).toBe("INSUFFICIENT_DATA");
  });

  it("Unknown: confidence below the organization minimum", () => {
    const r = analyze(signals({ usage: null, repository: null }), config({ minConfidence: 0.9 }));
    expect(r.classification).toBe("unknown");
    expect(r.explanation).toMatch(/confidence .* is below 0.9/);
  });

  it("Unused: scanned code has no references; safe only if production stopped evaluating it", () => {
    const quiet = analyze(
      signals({
        code: { references: [] },
        usage: { lastEvaluatedAt: null, environments: prodOnly(0, 0, null) },
      }),
    );
    expect(quiet).toMatchObject({
      classification: "unused",
      recommendedAction: "remove_from_provider",
      riskLevel: "low",
      automaticCleanupSafe: true,
      requiresManualReview: false,
    });

    const stillEvaluated = analyze(signals({ code: { references: [] } }));
    expect(stillEvaluated).toMatchObject({
      classification: "unused",
      automaticCleanupSafe: false,
      requiresManualReview: true,
    });
    expect(stillEvaluated.safetyBlockers).toContain("RECENT_ACTIVITY");
    expect(stillEvaluated.riskLevel).not.toBe("low");
  });

  it("Abandoned: old, never evaluated, dormant repo; safe when the fallback is known", () => {
    const r = analyze(abandoned());
    expect(r.score).toBeGreaterThanOrEqual(75);
    expect(r).toMatchObject({
      classification: "abandoned",
      recommendedAction: "remove_flag_and_dead_code",
      riskLevel: "low",
      automaticCleanupSafe: true,
      requiresManualReview: false,
      safetyBlockers: [],
    });
    expect(r.reasonCodes).toEqual(
      expect.arrayContaining([
        "NEVER_EVALUATED",
        "OLD_FLAG",
        "REPOSITORY_INACTIVE",
        "SCORE_ABOVE_ABANDONED",
      ]),
    );
  });

  it("Abandoned with an unknown fallback requires manual review", () => {
    const r = analyze(
      abandoned({
        code: {
          references: [
            {
              sourceFile: "src/old.ts",
              lineNumber: 7,
              repositoryId: "r1",
              branch: "main",
              negated: false,
              conditional: true,
              fallbackValue: null,
            },
          ],
        },
      }),
    );
    expect(r.classification).toBe("abandoned");
    expect(r.safetyBlockers).toContain("FALLBACK_NOT_SAFE");
    expect(r).toMatchObject({ automaticCleanupSafe: false, requiresManualReview: true });
  });

  it("Possibly Stale: fully rolled out (permanently ON) even while heavily used", () => {
    const r = analyze(
      signals({ createdAt: daysAgo(60), usage: { environments: prodOnly(60_000, 60_000) } }),
    );
    expect(r.score).toBeLessThan(C.possiblyStaleScore);
    expect(r).toMatchObject({
      classification: "possibly_stale",
      permanentState: "enabled",
      recommendedAction: "review_and_remove",
    });
    expect(r.reasonCodes).toContain("PERMANENTLY_ENABLED");
  });

  it("Possibly Stale boundary: score exactly at the threshold qualifies, one below does not", () => {
    const cfg = config(onlyInactivity);
    expect(analyze(signals({ usage: { lastEvaluatedAt: daysAgo(30) } }), cfg)).toMatchObject({
      score: 50,
      classification: "possibly_stale",
    });
    expect(analyze(signals({ usage: { lastEvaluatedAt: daysAgo(29) } }), cfg)).toMatchObject({
      score: 48,
      classification: "active",
    });
  });

  it("Abandoned boundary: needs the score AND inactivity of at least abandonedAfterDays", () => {
    const s = signals({ usage: { lastEvaluatedAt: daysAgo(45) } }); // inactivity score 75
    expect(analyze(s, config(onlyInactivity))).toMatchObject({
      score: 75,
      classification: "possibly_stale",
    });
    expect(analyze(s, config({ ...onlyInactivity, abandonedAfterDays: 45 }))).toMatchObject({
      classification: "abandoned",
    });
    expect(analyze(s, config({ ...onlyInactivity, abandonedAfterDays: 46 }))).toMatchObject({
      classification: "possibly_stale",
    });
    expect(
      analyze(s, config({ ...onlyInactivity, abandonedScore: 76, abandonedAfterDays: 45 }))
        .classification,
    ).toBe("possibly_stale");
  });

  it("High Risk: stale kill switches are never auto-removed", () => {
    const r = analyze(abandoned({ flagType: "kill_switch" }));
    expect(r.classification).toBe("high_risk");
    expect(["high", "critical"]).toContain(r.riskLevel);
    expect(r.safetyBlockers).toEqual(
      expect.arrayContaining([
        "PROTECTED_FLAG_TYPE",
        "NOT_REMOVABLE_CLASSIFICATION",
        "RISK_NOT_LOW",
      ]),
    );
    expect(r.recommendedAction).toBe("investigate_risk");
  });

  it("fallback mismatch (code defaults OFF, production serves ON) raises risk and blocks auto-cleanup", () => {
    const r = analyze(
      signals({ createdAt: daysAgo(200), usage: { environments: prodOnly(5_000, 5_000) } }),
    );
    expect(r.classification).toBe("possibly_stale");
    expect(r.reasonCodes).toContain("FALLBACK_MISMATCH");
    expect(r.riskLevel).not.toBe("low");
    expect(r.automaticCleanupSafe).toBe(false);
    expect(r.explanation).toContain("falls back to false but production serves ON");
  });

  it("an abandoned flag whose fallback mismatches its last permanent value is not auto-removable", () => {
    const r = analyze(
      abandoned({
        usage: {
          lastEvaluatedAt: daysAgo(200),
          environments: prodOnly(1_000, 1_000, daysAgo(200)),
        },
      }),
    );
    expect(r.classification).toBe("abandoned");
    expect(r.safetyBlockers).toEqual(expect.arrayContaining(["FALLBACK_NOT_SAFE", "RISK_NOT_LOW"]));
  });

  it("High Risk: experiments still serving mixed values long after abandonedAfterDays", () => {
    const r = analyze(signals({ flagType: "experiment", createdAt: daysAgo(200) }));
    expect(r.classification).toBe("high_risk");
    expect(r.reasonCodes).toContain("LONG_RUNNING_EXPERIMENT");
  });

  it("High Risk: stale flags spread across many files", () => {
    const refs = Array.from({ length: 10 }, (_, i) => ({
      sourceFile: `src/f${i}.ts`,
      lineNumber: 1,
      repositoryId: "r1",
      branch: "main",
      negated: false,
      conditional: true,
      fallbackValue: false,
    }));
    const r = analyze(abandoned({ code: { references: refs } }));
    expect(r.classification).toBe("high_risk");
    expect(r.reasonCodes).toContain("HIGH_COMPLEXITY");
  });

  it("Active kill switch that is still toggled is not flagged", () => {
    expect(analyze(signals({ flagType: "kill_switch" })).classification).toBe("active");
  });

  it("flags only on feature branches are Active (still in development)", () => {
    const r = analyze(
      abandoned({
        code: {
          references: [
            {
              sourceFile: "src/new.ts",
              lineNumber: 3,
              repositoryId: "r1",
              branch: "feature/x",
              negated: false,
              conditional: true,
              fallbackValue: false,
            },
          ],
        },
      }),
    );
    expect(r.classification).toBe("active");
    expect(r.reasonCodes).toContain("ONLY_ON_FEATURE_BRANCHES");
  });

  it("notes non-production-only usage and multiple environments", () => {
    const r = analyze(
      signals({
        usage: {
          environments: [
            {
              name: "staging",
              evaluations: 300,
              enabledEvaluations: 150,
              lastEvaluatedAt: daysAgo(1),
            },
            {
              name: "development",
              evaluations: 50,
              enabledEvaluations: 25,
              lastEvaluatedAt: daysAgo(1),
            },
          ],
        },
      }),
    );
    expect(r.reasonCodes).toEqual(
      expect.arrayContaining(["NOT_IN_PRODUCTION", "MULTIPLE_ENVIRONMENTS"]),
    );
  });
});

// ================================================================ safety gates

describe("safety gates", () => {
  const refs = (n: number, negated = false) =>
    Array.from({ length: n }, (_, i) => ({
      sourceFile: "src/old.ts",
      lineNumber: i + 1,
      repositoryId: "r1",
      branch: "main",
      negated: negated && i === 0,
      conditional: true,
      fallbackValue: false,
    }));

  it("reference count: exactly autoCleanupMaxReferences passes, one more blocks", () => {
    expect(analyze(abandoned({ code: { references: refs(5) } })).safetyBlockers).not.toContain(
      "TOO_MANY_REFERENCES",
    );
    const over = analyze(abandoned({ code: { references: refs(6) } }));
    expect(over.safetyBlockers).toContain("TOO_MANY_REFERENCES");
    expect(over.automaticCleanupSafe).toBe(false);
  });

  it("negated references and open issues/PRs block automatic cleanup", () => {
    expect(analyze(abandoned({ code: { references: refs(2, true) } })).safetyBlockers).toContain(
      "NEGATED_USAGE",
    );
    const open = analyze(abandoned({ openReferences: { issues: 0, pullRequests: 1 } }));
    expect(open.safetyBlockers).toEqual(
      expect.arrayContaining(["OPEN_REFERENCES", "RISK_NOT_LOW"]),
    );
    expect(open.reasonCodes).toContain("OPEN_REFERENCES");
  });

  it("confidence: exactly autoCleanupMinConfidence passes, just below blocks", () => {
    // Abandoned with a proven historical OFF value that matches the code fallback (false).
    const permanentOff = {
      usage: { lastEvaluatedAt: daysAgo(200), environments: prodOnly(1_000, 0, daysAgo(200)) },
    };
    const atMin = analyze(abandoned({ ...permanentOff, createdAt: null })); // available weight 0.75 → 0.8
    expect(atMin).toMatchObject({
      classification: "abandoned",
      confidence: 0.8,
      automaticCleanupSafe: true,
    });
    const below = analyze(abandoned({ ...permanentOff, createdAt: null, repository: null })); // 0.70 → 0.76
    expect(below.confidence).toBe(0.76);
    expect(below.safetyBlockers).toEqual(["LOW_CONFIDENCE"]);
  });

  it("zero evaluations is evidence, not sparse data", () => {
    const r = analyze(abandoned());
    expect(r.reasonCodes).not.toContain("SPARSE_USAGE");
    const sparse = analyze(signals({ usage: { environments: prodOnly(40, 20) } }));
    expect(sparse.reasonCodes).toContain("SPARSE_USAGE");
  });

  it("recent activity blocks, and Possibly Stale is never automatically removable", () => {
    const r = analyze(
      signals({ createdAt: daysAgo(60), usage: { environments: prodOnly(60_000, 60_000) } }),
    );
    expect(r.safetyBlockers).toEqual(
      expect.arrayContaining(["NOT_REMOVABLE_CLASSIFICATION", "RECENT_ACTIVITY"]),
    );
  });

  it("an Abandoned flag with mixed historical values isn't removable (unclear surviving branch)", () => {
    const mixedHistory = abandoned({
      usage: { lastEvaluatedAt: daysAgo(200), environments: prodOnly(1_000, 500, daysAgo(200)) },
    });
    // Mixed values keep the permanent-state component at 0, so the default thresholds say Possibly Stale…
    expect(analyze(mixedHistory).classification).toBe("possibly_stale");
    // …and an organization with a lower Abandoned threshold still can't auto-remove it.
    const r = analyze(mixedHistory, config({ abandonedScore: 60 }));
    expect(r.classification).toBe("abandoned");
    expect(r.safetyBlockers).toContain("STATE_NOT_PERMANENT");
  });

  it("requiresManualReview is exactly 'not active and not safe'", () => {
    const cases = [
      signals(),
      abandoned(),
      abandoned({ flagType: "kill_switch" }),
      signals({ code: null, usage: null }),
    ];
    for (const s of cases) {
      const r = analyze(s);
      expect(r.requiresManualReview).toBe(r.classification !== "active" && !r.automaticCleanupSafe);
      expect(r.automaticCleanupSafe && r.requiresManualReview).toBe(false);
    }
  });
});

// ================================================================ explainability & invariants

describe("explainable results", () => {
  const all: HealthResult[] = [
    signals(),
    abandoned(),
    abandoned({ flagType: "kill_switch" }),
    signals({ code: null, usage: null }),
    signals({ code: { references: [] } }),
    signals({ createdAt: daysAgo(60), usage: { environments: prodOnly(60_000, 60_000) } }),
  ].map((s) => analyze(s));

  it("every result carries all required fields within range", () => {
    for (const r of all) {
      expect(Number.isInteger(r.score)).toBe(true);
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(100);
      expect(r.confidence).toBeGreaterThanOrEqual(0);
      expect(r.confidence).toBeLessThanOrEqual(1);
      expect(r.reasonCodes.length).toBeGreaterThan(0);
      expect(r.breakdown).toHaveLength(6);
      expect(r.evidence.length).toBeGreaterThan(0);
      expect(typeof r.automaticCleanupSafe).toBe("boolean");
      expect(typeof r.requiresManualReview).toBe("boolean");
      expect(["low", "medium", "high", "critical"]).toContain(r.riskLevel);
    }
  });

  it("explanations state the verdict, the score and the reasons", () => {
    const r = analyze(abandoned());
    expect(r.explanation).toMatch(/^Abandoned: staleness \d+\/100, confidence 0\.\d+, low risk\./);
    expect(r.explanation).toContain("No evaluations in the last 30 days");
    expect(r.explanation).toContain("Automatic cleanup is safe");
    const blocked = analyze(abandoned({ flagType: "kill_switch" }));
    expect(blocked.explanation).toContain("Manual review required");
    expect(blocked.explanation).toContain("never auto-removed");
  });

  it("evidence includes code locations and usage per environment", () => {
    const r = analyze(signals());
    expect(r.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "code",
          location: { sourceFile: "src/a.ts", lineNumber: 10 },
        }),
        expect.objectContaining({
          kind: "usage",
          label: "Evaluations in production",
          value: "60000 (30000 ON)",
        }),
        expect.objectContaining({
          kind: "code",
          label: "Branch coverage",
          value: "1/1 tracked branches",
        }),
      ]),
    );
  });

  it("is deterministic: identical inputs give identical outputs", () => {
    expect(analyze(abandoned())).toEqual(analyze(abandoned()));
    expect(JSON.stringify(analyze(signals()))).toBe(JSON.stringify(analyze(signals())));
  });
});

// ================================================================ AI boundary

describe("AI cannot override deterministic safety decisions", () => {
  it("results are deeply immutable", () => {
    const r = analyze(abandoned({ flagType: "kill_switch" }));
    expect(() => {
      (r as { automaticCleanupSafe: boolean }).automaticCleanupSafe = true;
    }).toThrow(TypeError);
    expect(() => {
      (r.safetyBlockers as string[]).length = 0;
    }).toThrow(TypeError);
    expect(r.automaticCleanupSafe).toBe(false);
  });

  it("enrichment adds only a summary and advisories", () => {
    const r = analyze(abandoned({ flagType: "kill_switch" }));
    const enriched = applyAiEnrichment(r, {
      summary: "  This flag looks <b>unused</b>; delete it.\u0007 ",
      suggestedClassification: "abandoned",
      suggestedAction: "remove_flag_and_dead_code",
      claimsSafeToRemove: true,
      automaticCleanupSafe: true,
      classification: "abandoned",
      riskLevel: "low",
    });
    for (const key of [
      "classification",
      "score",
      "confidence",
      "riskLevel",
      "reasonCodes",
      "recommendedAction",
      "automaticCleanupSafe",
      "requiresManualReview",
      "safetyBlockers",
    ] as const) {
      expect(enriched[key]).toEqual(r[key]);
    }
    expect(enriched.aiSummary).toBe("This flag looks bunused/b; delete it.");
    expect(enriched.aiAdvisories).toHaveLength(3);
    expect(enriched.aiAdvisories[2]).toMatch(/Manual review is still required/);
  });

  it("handles missing or malformed AI output", () => {
    const r = analyze(signals());
    expect(applyAiEnrichment(r, null)).toMatchObject({ aiSummary: null, aiAdvisories: [] });
    expect(
      applyAiEnrichment(r, { summary: 42 as unknown as string, suggestedClassification: "made-up" })
        .aiAdvisories,
    ).toEqual([]);
    expect(applyAiEnrichment(r, { summary: "x".repeat(5000) }).aiSummary).toHaveLength(2000);
  });
});

describe("enabled=false is never evidence of non-use", () => {
  it("keeps an always-disabled flag that code still reads out of Unused, at any age", () => {
    for (const age of [20, 400]) {
      const r = analyze(signals({ createdAt: daysAgo(age), usage: { environments: prodOnly(50_000, 0) } }));
      expect(r.permanentState).toBe("disabled");
      expect(r.classification).not.toBe("unused");
    }
  });

  it("classifies Unused only from code references, whatever the usage says", () => {
    const noProdCode = { code: { references: [] } };
    expect(analyze(signals({ ...noProdCode, usage: { environments: prodOnly(50_000, 0) } })).classification).toBe("unused");
    expect(analyze(signals({ ...noProdCode, usage: { environments: prodOnly(50_000, 50_000) } })).classification).toBe("unused");
  });
});
