import { describe, expect, it } from "vitest";
import {
  analyzeFlag,
  buildFlagSignals,
  extractFallback,
  healthToFindingDraft,
  resolveAnalysisConfig,
} from "@/domain/analysis";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { DetectionEngine } from "@/domain/detection";
import { DEFAULT_SETTINGS, type FeatureFlag } from "@/domain/models";
import { actors, ORG, setup } from "../support/seed";

const NOW = new Date("2026-06-01T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

const flag = (
  o: Partial<FeatureFlag> = {},
): Pick<FeatureFlag, "key" | "classification" | "owner" | "firstSeenAt" | "lastSeenAt"> => ({
  key: "billing.legacy",
  classification: "release",
  owner: { uid: "u1", email: null, team: null },
  firstSeenAt: daysAgo(400),
  lastSeenAt: daysAgo(1),
  ...o,
});

describe("extractFallback", () => {
  it.each([
    ['ldClient.boolVariation("k", ctx, false)', false],
    ['client.BoolVariation("k", ctx, true)', true],
    ['configCatClient.getValueAsync("k", true)', true],
    ['ldclient.get().variation("k", user, False)', false],
    ['isFeatureEnabled("k")', null],
    ['getTreatment("k")', null],
    ['isFeatureEnabled("other", false)', null],
  ])("%s → %s", (snippet, expected) => {
    expect(extractFallback(snippet, "k")).toBe(expected);
  });
});

describe("buildFlagSignals", () => {
  it("turns detections, aggregates and repository data into signals", () => {
    const { detections } = new DetectionEngine().scanFile(
      "src/billing.ts",
      ['if (!ldClient.boolVariation("billing.legacy", ctx, false)) {', "  legacy();", "}"].join(
        "\n",
      ),
    );
    const s = buildFlagSignals({
      flag: flag(),
      scan: {
        scannedAt: NOW,
        references: detections.map((d) => ({ detection: d, repositoryId: "r1", branch: "main" })),
        trackedBranches: ["main"],
        defaultBranches: ["main"],
      },
      usage: {
        windowDays: 30,
        aggregates: [
          {
            environment: "production",
            evaluations: 500,
            enabledEvaluations: 0,
            lastSeenAt: daysAgo(40),
          },
          {
            environment: "production",
            evaluations: 300,
            enabledEvaluations: 0,
            lastSeenAt: daysAgo(35),
          },
          { environment: "staging", evaluations: 0, enabledEvaluations: 0, lastSeenAt: daysAgo(1) },
        ],
      },
      repository: { lastCommitAt: daysAgo(200), commitsLast90Days: 0, archived: false },
      openReferences: { issues: 0, pullRequests: 0 },
    });
    expect(s.code!.references).toEqual([
      {
        sourceFile: "src/billing.ts",
        lineNumber: 1,
        repositoryId: "r1",
        branch: "main",
        negated: true,
        conditional: true,
        fallbackValue: false,
        inTest: false,
      },
    ]);
    expect(s.code!.declarations).toEqual([]);
    expect(s.code!.dynamicReferenceFiles).toBe(0);
    expect(s.usage!.environments).toEqual([
      { name: "production", evaluations: 800, enabledEvaluations: 0, lastEvaluatedAt: daysAgo(35) },
      { name: "staging", evaluations: 0, enabledEvaluations: 0, lastEvaluatedAt: null },
    ]);
    expect(s.usage!.lastEvaluatedAt).toEqual(daysAgo(35));
    expect(s.ownerKnown).toBe(true);
    expect(s.createdAt).toEqual(daysAgo(400));
  });

  it("falls back to the flag's last-seen date when the scan found no references", () => {
    const s = buildFlagSignals({
      flag: flag({ owner: null }),
      scan: { scannedAt: NOW, references: [], trackedBranches: [], defaultBranches: [] },
      usage: null,
    });
    expect(s.code!.lastReferencedAt).toEqual(daysAgo(1));
    expect(s.ownerKnown).toBe(false);
    expect(s.usage).toBeNull();
  });
});

describe("findings from health results", () => {
  const ctx = { repositoryId: "r1", branch: "main", scanId: "scan1" };
  const base = {
    flag: flag(),
    scan: {
      scannedAt: NOW,
      references: [
        {
          detection: {
            flagKey: "billing.legacy",
            sourceFile: "src/b.ts",
            lineNumber: 4,
            codeSnippet: 'if (ldClient.boolVariation("billing.legacy", ctx, false)) {',
            conditionalBehavior: { kind: "if" as const, negated: false, hasElse: false },
          },
          repositoryId: "r1",
          branch: "main",
        },
      ],
      trackedBranches: ["main"],
      defaultBranches: ["main"],
    },
    repository: { lastCommitAt: daysAgo(300), commitsLast90Days: 0, archived: false },
    openReferences: { issues: 0, pullRequests: 0 },
  };

  it("maps an abandoned, safe flag to a safe_to_remove finding with every health field", () => {
    const result = analyzeFlag(
      buildFlagSignals({
        ...base,
        usage: {
          windowDays: 30,
          aggregates: [
            {
              environment: "production",
              evaluations: 0,
              enabledEvaluations: 0,
              lastSeenAt: daysAgo(30),
            },
          ],
        },
      }),
      { now: NOW },
    );
    expect(result.classification).toBe("abandoned");
    const draft = healthToFindingDraft(result, ctx)!;
    expect(draft).toMatchObject({
      flagKey: "billing.legacy",
      type: "stale_flag",
      classification: "safe_to_remove",
      healthClassification: "abandoned",
      automaticCleanupSafe: true,
      requiresManualReview: false,
      recommendedAction: "remove_flag_and_dead_code",
      risk: "low",
      score: result.score,
      confidence: result.confidence,
      evidence: [{ filePath: "src/b.ts", line: 4, snippet: "Conditional reference" }],
    });
    expect(Object.keys(draft.scoreBreakdown!)).toHaveLength(6);
  });

  it("uses fully_rolled_out for permanently-on flags and skips Active/Unknown flags", () => {
    const rolledOut = analyzeFlag(
      buildFlagSignals({
        ...base,
        flag: flag({ firstSeenAt: daysAgo(60) }),
        usage: {
          windowDays: 30,
          aggregates: [
            {
              environment: "production",
              evaluations: 50_000,
              enabledEvaluations: 50_000,
              lastSeenAt: daysAgo(1),
            },
          ],
        },
      }),
      { now: NOW },
    );
    expect(healthToFindingDraft(rolledOut, ctx)).toMatchObject({
      type: "fully_rolled_out",
      classification: "review_required",
      requiresManualReview: true,
    });

    const unknown = analyzeFlag(buildFlagSignals({ flag: flag(), scan: null, usage: null }), {
      now: NOW,
    });
    expect(healthToFindingDraft(unknown, ctx)).toBeNull();
  });

  it("persists the health fields through FindingService", async () => {
    const { services } = setup(() => NOW);
    const result = analyzeFlag(
      buildFlagSignals({ ...base, usage: { windowDays: 30, aggregates: [] } }),
      { now: NOW },
    );
    const draft = healthToFindingDraft(result, ctx)!;
    await services.findings.recordDrafts(ORG, [draft]);
    const stored = await services.repos.findings.get(
      ORG,
      findingIdFor(draft.type, flagIdForKey(draft.flagKey), "r1", "main"),
    );
    expect(stored?.data).toMatchObject({
      healthClassification: result.classification,
      confidence: result.confidence,
      reasonCodes: [...result.reasonCodes],
      recommendedAction: result.recommendedAction,
      automaticCleanupSafe: result.automaticCleanupSafe,
      requiresManualReview: result.requiresManualReview,
      aiSummary: null,
    });
  });
});

describe("per-organization analysis settings", () => {
  it("are stored by admins, validated, and resolve into the engine config", async () => {
    const { services } = setup(() => NOW);
    await expect(
      services.settings.update(actors.admin, ORG, "analysis", {
        possiblyStaleScore: 80,
        abandonedScore: 70,
      }),
    ).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(
      services.settings.update(actors.maintainer, ORG, "analysis", { abandonedScore: 90 }),
    ).rejects.toMatchObject({ code: "permission-denied" });

    const saved = await services.settings.update(actors.admin, ORG, "analysis", {
      weights: { ...DEFAULT_SETTINGS.analysis.weights, inactivity: 0.6, age: 0.1 },
    });
    const config = resolveAnalysisConfig(saved, DEFAULT_SETTINGS.general);
    expect(config.weights.inactivity).toBeGreaterThan(config.weights.age);
    expect(Object.values(config.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });
});
