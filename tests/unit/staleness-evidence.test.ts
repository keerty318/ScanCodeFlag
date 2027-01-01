import { describe, expect, it } from "vitest";
import { analyzeFlag } from "@/domain/analysis/analyze";
import { DEFAULT_ANALYSIS_CONFIG as C } from "@/domain/analysis/config";
import { recommendationForResult } from "@/domain/analysis/recommendation";
import type { CodeReference, FlagSignals } from "@/domain/analysis/types";
import { FINDING_CLASSIFICATIONS, recommendationFor } from "@/domain/models/finding";
import { healthToFindingDraft } from "@/domain/analysis/to-finding";

/**
 * Phase 4: evidence beyond production references (test references, config
 * declarations, dynamic keys), missing telemetry, conflicting evidence, and
 * the KEEP / REVIEW / CLEANUP outcome. Expected values are written by hand.
 */

const NOW = new Date("2026-06-01T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 864e5);
const ref = (o: Partial<CodeReference> = {}): CodeReference => ({
  sourceFile: "src/a.ts",
  lineNumber: 10,
  repositoryId: "r1",
  branch: "main",
  negated: false,
  conditional: true,
  fallbackValue: false,
  inTest: false,
  ...o,
});
const prod = (evaluations: number, enabled: number, last: Date | null) => [
  { name: "production", evaluations, enabledEvaluations: enabled, lastEvaluatedAt: last },
];

type Overrides = Partial<Omit<FlagSignals, "code">> & {
  code?: Partial<NonNullable<FlagSignals["code"]>> | null;
};
function signals(o: Overrides = {}): FlagSignals {
  const base: FlagSignals = {
    flagKey: "checkout.v2",
    flagType: "release",
    ownerKnown: true,
    createdAt: daysAgo(400),
    code: {
      lastScannedAt: NOW,
      lastReferencedAt: NOW,
      references: [ref()],
      trackedBranches: ["main"],
      defaultBranches: ["main"],
      declarations: [],
      dynamicReferenceFiles: 0,
    },
    usage: { windowDays: 30, lastEvaluatedAt: null, environments: prod(0, 0, null) },
    repository: { lastCommitAt: daysAgo(300), commitsLast90Days: 0, archived: false },
    openReferences: { issues: 0, pullRequests: 0 },
  };
  const { code, ...rest } = o;
  return {
    ...base,
    ...rest,
    code: code === null ? null : code ? { ...base.code!, ...code } : base.code,
  };
}
const analyze = (s: FlagSignals) => analyzeFlag(s, { now: NOW, config: C });

describe("known outcomes", () => {
  it("known stale: old, never evaluated in production, dormant repository → Abandoned, CLEANUP", () => {
    const r = analyze(signals());
    expect(r).toMatchObject({ classification: "abandoned", automaticCleanupSafe: true });
    expect(recommendationForResult(r)).toBe("CLEANUP");
  });

  it("active: young, heavily used with mixed values → Active, KEEP", () => {
    const r = analyze(
      signals({
        createdAt: daysAgo(20),
        usage: {
          windowDays: 30,
          lastEvaluatedAt: daysAgo(1),
          environments: prod(60_000, 30_000, daysAgo(1)),
        },
        repository: { lastCommitAt: daysAgo(2), commitsLast90Days: 40, archived: false },
      }),
    );
    expect(r.classification).toBe("active");
    expect(recommendationForResult(r)).toBe("KEEP");
  });

  it.each([
    ["enabled", 5000, "PERMANENTLY_ENABLED"],
    ["disabled", 0, "PERMANENTLY_DISABLED"],
  ] as const)("permanently %s in production is recognised and cited", (state, enabled, code) => {
    const r = analyze(
      signals({
        usage: {
          windowDays: 30,
          lastEvaluatedAt: daysAgo(2),
          environments: prod(5000, enabled, daysAgo(2)),
        },
      }),
    );
    expect(r.permanentState).toBe(state);
    expect(r.reasonCodes).toContain(code);
    expect(r.classification).not.toBe("active");
  });
});

describe("missing telemetry is not proof of inactivity", () => {
  it("never classifies a referenced flag Abandoned without usage data, and says why", () => {
    const r = analyze(signals({ usage: null }));
    expect(r.classification).toBe("possibly_stale");
    expect(r.reasonCodes).toEqual(
      expect.arrayContaining(["NO_USAGE_DATA", "ABANDONED_NEEDS_USAGE"]),
    );
    expect(r.automaticCleanupSafe).toBe(false);
    expect(recommendationForResult(r)).toBe("REVIEW");
  });

  it("holds for every age and repository state (it was Abandoned from age alone before)", () => {
    for (const age of [400, 800, 2000]) {
      for (const repository of [
        { lastCommitAt: daysAgo(30), commitsLast90Days: 5, archived: false },
        { lastCommitAt: daysAgo(900), commitsLast90Days: 0, archived: false },
        { lastCommitAt: daysAgo(900), commitsLast90Days: 0, archived: true },
      ]) {
        expect(
          analyze(signals({ createdAt: daysAgo(age), usage: null, repository })).classification,
          `age ${age}`,
        ).not.toBe("abandoned");
      }
    }
  });

  it("boundary: the same flag with usage data showing zero evaluations is Abandoned", () => {
    expect(
      analyze(
        signals({
          usage: { windowDays: 30, lastEvaluatedAt: null, environments: prod(0, 0, null) },
        }),
      ).classification,
    ).toBe("abandoned");
  });

  it("no code scan and no usage data → Unknown (REVIEW), never a cleanup", () => {
    const r = analyze(signals({ code: null, usage: null }));
    expect(r.classification).toBe("unknown");
    expect(r.reasonCodes).toContain("INSUFFICIENT_DATA");
    expect(recommendationForResult(r)).toBe("REVIEW");
  });
});

describe("dynamic references", () => {
  it("an unreferenced flag in a repository with dynamic flag keys loses confidence and can't be auto-cleaned", () => {
    const plain = analyze(signals({ code: { references: [] } }));
    const dynamic = analyze(signals({ code: { references: [], dynamicReferenceFiles: 3 } }));
    expect(plain.classification).toBe("unused");
    expect(dynamic.confidence).toBeCloseTo(plain.confidence * 0.7, 1);
    expect(dynamic.reasonCodes).toContain("DYNAMIC_REFERENCES_PRESENT");
    expect(dynamic.safetyBlockers).toContain("DYNAMIC_REFERENCES");
    expect(dynamic.automaticCleanupSafe).toBe(false);
    expect(recommendationForResult(dynamic)).toBe("REVIEW");
  });

  it("dynamic keys elsewhere don't change the verdict for a flag that is referenced directly", () => {
    const direct = analyze(signals());
    const withDynamic = analyze(signals({ code: { dynamicReferenceFiles: 3 } }));
    expect(withDynamic).toMatchObject({
      classification: direct.classification,
      confidence: direct.confidence,
      automaticCleanupSafe: direct.automaticCleanupSafe,
    });
    expect(withDynamic.reasonCodes).not.toContain("DYNAMIC_REFERENCES_PRESENT");
    expect(withDynamic.evidence).toContainEqual(
      expect.objectContaining({ label: "Files with dynamic flag keys", value: 3 }),
    );
  });
});

describe("test references", () => {
  it("a flag read only by tests is Unused in production code, and its tests must be updated", () => {
    const r = analyze(
      signals({ code: { references: [ref({ sourceFile: "src/a.test.ts", inTest: true })] } }),
    );
    expect(r.classification).toBe("unused");
    expect(r.reasonCodes).toContain("ONLY_TEST_REFERENCES");
    expect(r.safetyBlockers).toContain("TEST_REFERENCES_REMAIN");
    expect(recommendationForResult(r)).toBe("REVIEW");
  });

  it("test references next to production ones are cited but don't change the classification", () => {
    const base = analyze(signals());
    const r = analyze(
      signals({
        code: { references: [ref(), ref({ sourceFile: "src/a.test.ts", inTest: true })] },
      }),
    );
    expect(r.classification).toBe(base.classification);
    expect(r.reasonCodes).toContain("TEST_REFERENCES");
    expect(r.evidence).toContainEqual(
      expect.objectContaining({ label: "Conditional reference (test)" }),
    );
  });
});

describe("configuration declarations", () => {
  it("are cited with their location, as evidence only", () => {
    const declarations = [
      { sourceFile: "config/flags.json", lineNumber: 4, provider: "config", defaultValue: true },
    ];
    const base = analyze(signals());
    const r = analyze(signals({ code: { declarations } }));
    expect(r.reasonCodes).toContain("DECLARED_IN_CONFIG");
    expect(r.explanation).toContain("config/flags.json:4");
    expect(r.evidence).toContainEqual({
      kind: "config",
      label: "Declared (config)",
      value: true,
      location: { sourceFile: "config/flags.json", lineNumber: 4 },
    });
    expect(r).toMatchObject({
      classification: base.classification,
      score: base.score,
      automaticCleanupSafe: base.automaticCleanupSafe,
    });
  });

  it("a declared-only flag (no code references) is Unused in code, with the declaration cited", () => {
    const r = analyze(
      signals({
        code: {
          references: [],
          declarations: [
            {
              sourceFile: "config/flags.json",
              lineNumber: 5,
              provider: "config",
              defaultValue: false,
            },
          ],
        },
      }),
    );
    expect(r.classification).toBe("unused");
    expect(r.reasonCodes).toEqual(
      expect.arrayContaining(["NO_CODE_REFERENCES", "DECLARED_IN_CONFIG"]),
    );
  });
});

describe("conflicting evidence", () => {
  it("no code references but production still evaluates it: Unused, higher risk, blocked (REVIEW)", () => {
    const r = analyze(
      signals({
        code: { references: [] },
        usage: {
          windowDays: 30,
          lastEvaluatedAt: daysAgo(1),
          environments: prod(9000, 4500, daysAgo(1)),
        },
      }),
    );
    expect(r.classification).toBe("unused");
    expect(r.riskLevel).not.toBe("low");
    expect(r.safetyBlockers).toContain("RECENT_ACTIVITY");
    expect(recommendationForResult(r)).toBe("REVIEW");
  });

  it("production serves ON but the code falls back to OFF: cleanup is blocked", () => {
    const r = analyze(
      signals({
        usage: {
          windowDays: 30,
          lastEvaluatedAt: daysAgo(90),
          environments: prod(5000, 5000, daysAgo(90)),
        },
      }),
    );
    expect(r.reasonCodes).toContain("FALLBACK_MISMATCH");
    expect(r.automaticCleanupSafe).toBe(false);
  });
});

describe("staleness, risk and confidence stay separate; findings agree", () => {
  it("a stale kill switch keeps its staleness but is high risk and never CLEANUP", () => {
    const r = analyze(signals({ flagType: "kill_switch" }));
    expect(r.classification).toBe("high_risk");
    expect(r.riskLevel).not.toBe("low");
    expect(recommendationForResult(r)).toBe("REVIEW");
  });

  it("the finding's stored recommendation equals the result's", () => {
    for (const s of [
      signals(),
      signals({ usage: null }),
      signals({ code: { references: [], dynamicReferenceFiles: 2 } }),
      signals({ flagType: "kill_switch" }),
    ]) {
      const r = analyze(s);
      const draft = healthToFindingDraft(r, { repositoryId: "r1", branch: "main" });
      if (draft) expect(recommendationFor(draft.classification)).toBe(recommendationForResult(r));
    }
    expect(FINDING_CLASSIFICATIONS.length).toBe(4);
  });
});
