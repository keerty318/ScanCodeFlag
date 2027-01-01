// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  summarizeUsage,
  toSourceReferences,
  healthToFindingDraft,
  type ScannedReference,
} from "@/domain/analysis/to-finding";
import type { HealthResult } from "@/domain/analysis/types";
import {
  applyFilters,
  facetOptions,
  filtersToSearchParams,
  isActionable,
  matchesLastUsage,
  paginate,
  parseListFilters,
  queryRows,
  sortRows,
  type FilterableRow,
} from "@/domain/dashboard/filters";
import {
  buildEvidenceTimeline,
  potentialImpact,
  type InsightFinding,
} from "@/domain/dashboard/finding-insights";
import { buildClassificationTrend, computeDashboardMetrics } from "@/domain/dashboard/metrics";
import type { ScanSummary } from "@/domain/models/scan";

const NOW = new Date("2026-06-30T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function row(key: string, overrides: Partial<FilterableRow> = {}): FilterableRow {
  return {
    key,
    repositoryIds: ["web"],
    branches: ["main"],
    environments: ["production"],
    classification: "possibly_stale",
    risk: "low",
    score: 50,
    lastUsageDate: daysAgo(10),
    languages: ["typescript"],
    detectionMethods: ["launchdarkly:variation"],
    referenceCount: 3,
    lastScanAt: daysAgo(1),
    ...overrides,
  };
}

describe("parseListFilters", () => {
  it("parses valid params and falls back to defaults for invalid ones", () => {
    expect(parseListFilters({})).toMatchObject({
      lastUsage: "any",
      status: "actionable",
      sort: "risk",
      page: 1,
    });
    const f = parseListFilters({
      repository: "web",
      classification: "abandoned",
      risk: "nope",
      scoreMin: "40",
      scoreMax: "999",
      lastUsage: "not_90d",
      sort: "references",
      page: "-3",
      q: ["  checkout ", "ignored"],
      language: "",
    });
    expect(f).toMatchObject({
      repository: "web",
      classification: "abandoned",
      scoreMin: 40,
      lastUsage: "not_90d",
      sort: "references",
      page: 1,
      q: "checkout",
    });
    expect(f.risk).toBeUndefined();
    expect(f.scoreMax).toBeUndefined();
    expect(f.language).toBeUndefined();
  });

  it("serializes without defaults", () => {
    const qs = filtersToSearchParams({ ...parseListFilters({}), risk: "high", page: 1 }).toString();
    expect(qs).toBe("risk=high");
    expect(filtersToSearchParams({ sort: "score", page: 3 }).toString()).toBe("sort=score&page=3");
  });
});

describe("filtering", () => {
  const rows = [
    row("a.checkout", { risk: "high", score: 80, languages: ["typescript", "go"] }),
    row("b.search", {
      repositoryIds: ["api"],
      branches: ["develop"],
      environments: ["staging"],
      classification: "abandoned",
      score: 20,
    }),
    row("c.legacy", {
      lastUsageDate: null,
      detectionMethods: ["env:process.env"],
      referenceCount: 0,
      classification: "unused",
    }),
  ];
  const keys = (r: FilterableRow[]) => r.map((x) => x.key);
  const f = (params: Record<string, string>) => parseListFilters(params);

  it("filters by every supported dimension", () => {
    expect(keys(applyFilters(rows, f({ repository: "api" }), NOW))).toEqual(["b.search"]);
    expect(keys(applyFilters(rows, f({ branch: "develop" }), NOW))).toEqual(["b.search"]);
    expect(keys(applyFilters(rows, f({ environment: "staging" }), NOW))).toEqual(["b.search"]);
    expect(keys(applyFilters(rows, f({ classification: "unused" }), NOW))).toEqual(["c.legacy"]);
    expect(keys(applyFilters(rows, f({ risk: "high" }), NOW))).toEqual(["a.checkout"]);
    expect(keys(applyFilters(rows, f({ scoreMin: "30", scoreMax: "60" }), NOW))).toEqual([
      "c.legacy",
    ]);
    expect(keys(applyFilters(rows, f({ language: "go" }), NOW))).toEqual(["a.checkout"]);
    expect(keys(applyFilters(rows, f({ method: "env:process.env" }), NOW))).toEqual(["c.legacy"]);
    expect(keys(applyFilters(rows, f({ lastUsage: "never" }), NOW))).toEqual(["c.legacy"]);
    expect(keys(applyFilters(rows, f({ q: "SEARCH" }), NOW))).toEqual(["b.search"]);
    expect(keys(applyFilters(rows, f({ repository: "web", risk: "high" }), NOW))).toEqual([
      "a.checkout",
    ]);
  });

  it("matches last-usage windows, treating no data as not recently used", () => {
    expect(matchesLastUsage(daysAgo(5), "7d", NOW)).toBe(true);
    expect(matchesLastUsage(daysAgo(10), "7d", NOW)).toBe(false);
    expect(matchesLastUsage(daysAgo(45), "not_30d", NOW)).toBe(true);
    expect(matchesLastUsage(daysAgo(45), "not_90d", NOW)).toBe(false);
    expect(matchesLastUsage(null, "not_90d", NOW)).toBe(true);
    expect(matchesLastUsage(null, "30d", NOW)).toBe(false);
    expect(matchesLastUsage(null, "any", NOW)).toBe(true);
  });

  it("treats open, reviewed, approved and expired snoozes as actionable", () => {
    expect(isActionable({ status: "open" }, NOW)).toBe(true);
    expect(isActionable({ status: "approved" }, NOW)).toBe(true);
    expect(isActionable({ status: "ignored" }, NOW)).toBe(false);
    expect(isActionable({ status: "resolved" }, NOW)).toBe(false);
    expect(isActionable({ status: "snoozed", snoozedUntil: daysAgo(-3) }, NOW)).toBe(false);
    expect(isActionable({ status: "snoozed", snoozedUntil: daysAgo(1) }, NOW)).toBe(true);
    const triaged = [row("x", { status: "open" }), row("y", { status: "ignored" })];
    expect(keys(applyFilters(triaged, f({}), NOW))).toEqual(["x"]);
    expect(keys(applyFilters(triaged, f({ status: "all" }), NOW))).toEqual(["x", "y"]);
    expect(keys(applyFilters(triaged, f({ status: "ignored" }), NOW))).toEqual(["y"]);
  });
});

describe("sorting and pagination", () => {
  const rows = [
    row("low.high-score", {
      risk: "low",
      score: 90,
      referenceCount: 1,
      lastUsageDate: daysAgo(100),
      lastScanAt: daysAgo(5),
    }),
    row("critical", {
      risk: "critical",
      score: 40,
      referenceCount: 9,
      lastUsageDate: daysAgo(2),
      lastScanAt: null,
    }),
    row("high", {
      risk: "high",
      score: 60,
      referenceCount: 4,
      lastUsageDate: null,
      lastScanAt: daysAgo(1),
    }),
    row("high.tie", {
      risk: "high",
      score: 60,
      referenceCount: 4,
      lastUsageDate: daysAgo(30),
      lastScanAt: daysAgo(1),
    }),
  ];
  const keys = (r: FilterableRow[]) => r.map((x) => x.key);

  it("sorts by risk, score, last usage, references and recent scan with stable tie-breaks", () => {
    expect(keys(sortRows(rows, "risk"))).toEqual([
      "critical",
      "high",
      "high.tie",
      "low.high-score",
    ]);
    expect(keys(sortRows(rows, "score"))).toEqual([
      "low.high-score",
      "high",
      "high.tie",
      "critical",
    ]);
    expect(keys(sortRows(rows, "last_usage"))).toEqual([
      "high",
      "low.high-score",
      "high.tie",
      "critical",
    ]);
    expect(keys(sortRows(rows, "references"))).toEqual([
      "critical",
      "high",
      "high.tie",
      "low.high-score",
    ]);
    expect(keys(sortRows(rows, "recent_scan"))).toEqual([
      "high",
      "high.tie",
      "low.high-score",
      "critical",
    ]);
    expect(keys(rows)).toEqual(["low.high-score", "critical", "high", "high.tie"]); // input untouched
  });

  it("paginates and clamps the page", () => {
    const many = Array.from({ length: 30 }, (_, i) => i);
    expect(paginate(many, 2, 25)).toMatchObject({
      items: [25, 26, 27, 28, 29],
      page: 2,
      pageCount: 2,
      total: 30,
    });
    expect(paginate(many, 9, 25).page).toBe(2);
    expect(paginate([], 1, 25)).toMatchObject({ items: [], page: 1, pageCount: 1, total: 0 });
    expect(
      queryRows(rows, parseListFilters({ sort: "score" }), NOW, 2).items.map((r) => r.key),
    ).toEqual(["low.high-score", "high"]);
  });

  it("collects facet options from the data", () => {
    expect(
      facetOptions([
        row("a", { languages: ["go", "python"] }),
        row("b", { repositoryIds: ["api"] }),
      ]),
    ).toEqual({
      repositories: ["api", "web"],
      branches: ["main"],
      environments: ["production"],
      languages: ["go", "python", "typescript"],
      methods: ["launchdarkly:variation"],
    });
  });
});

describe("dashboard metrics", () => {
  it("counts flags by classification, high risk, and actionable cleanup opportunities", () => {
    const m = computeDashboardMetrics(
      [
        { classification: "active", risk: "low" },
        { classification: "abandoned", risk: "medium" },
        { classification: "possibly_stale", risk: "critical" },
        { classification: "high_risk", risk: "low" },
      ],
      [
        { classification: "abandoned", status: "open", snoozedUntil: null },
        { classification: "unused", status: "approved", snoozedUntil: null },
        { classification: "possibly_stale", status: "ignored", snoozedUntil: null },
        { classification: "high_risk", status: "open", snoozedUntil: null },
        { classification: "abandoned", status: "snoozed", snoozedUntil: daysAgo(-5) },
      ],
      NOW,
    );
    expect(m).toMatchObject({
      totalFlags: 4,
      highRisk: 2,
      cleanupOpportunities: 2,
      openFindings: 3,
      approvedCleanups: 1,
    });
    expect(m.byClassification).toMatchObject({
      active: 1,
      abandoned: 1,
      possibly_stale: 1,
      high_risk: 1,
      unused: 0,
      unknown: 0,
    });
  });

  const summary = (active: number, abandoned: number): ScanSummary => ({
    flags: active + abandoned,
    byClassification: { active, possibly_stale: 0, abandoned, unused: 0, high_risk: 0, unknown: 0 },
    byRisk: { low: active + abandoned, medium: 0, high: 0, critical: 0 },
    cleanupOpportunities: abandoned,
  });

  it("builds a daily trend from the latest completed scan per repository and branch", () => {
    const trend = buildClassificationTrend(
      [
        { repositoryId: "web", branch: "main", completedAt: daysAgo(5), summary: summary(10, 2) },
        { repositoryId: "web", branch: "main", completedAt: daysAgo(2), summary: summary(8, 5) },
        { repositoryId: "api", branch: "main", completedAt: daysAgo(3), summary: summary(4, 1) },
        { repositoryId: "api", branch: "main", completedAt: null, summary: null }, // running: ignored
      ],
      NOW,
      7,
    );
    expect(trend).toHaveLength(7);
    expect(trend.map((p) => p.date)).toEqual([
      "2026-06-24",
      "2026-06-25",
      "2026-06-26",
      "2026-06-27",
      "2026-06-28",
      "2026-06-29",
      "2026-06-30",
    ]);
    expect(trend[0]!.total).toBe(0);
    expect(trend[1]!.byClassification).toMatchObject({ active: 10, abandoned: 2 }); // web only
    expect(trend[3]!.byClassification).toMatchObject({ active: 14, abandoned: 3 }); // web(5d) + api
    expect(trend[6]!).toMatchObject({
      total: 18,
      cleanupOpportunities: 6,
      byClassification: { active: 12, abandoned: 6 },
    }); // web(2d) + api
  });
});

describe("finding insights", () => {
  const base: InsightFinding = {
    risk: "low",
    referenceCount: 3,
    sourceReferences: [
      { filePath: "src/a.ts", negated: false, language: "typescript" },
      { filePath: "src/a.ts", negated: true, language: "typescript" },
      { filePath: "app/b.py", negated: false, language: "python" },
    ],
    usageSummary: { windowDays: 90, evaluationCount: 0, environments: [] },
    permanentState: null,
    safetyBlockers: [],
    automaticCleanupSafe: true,
  };

  it("describes code reach, kept branches, missing data, live usage and blockers", () => {
    expect(potentialImpact(base)).toEqual([
      "Cleanup touches 3 references in 2 files (python, typescript).",
      "1 reference uses the flag negated; the cleanup must keep the correct branch.",
    ]);
    const risky = potentialImpact({
      ...base,
      risk: "critical",
      referenceCount: 0,
      sourceReferences: [],
      permanentState: "enabled",
      usageSummary: null,
      automaticCleanupSafe: false,
      safetyBlockers: ["RISK_NOT_LOW", "UNKNOWN_CODE"],
    });
    expect(risky).toContain(
      "No code references: cleanup is limited to retiring the flag in its provider.",
    );
    expect(risky).toContain(
      "Production always serves ON: cleanup keeps the enabled code path and deletes the fallback branch.",
    );
    expect(risky).toContain(
      "No usage data was imported: untracked clients or services may still evaluate this flag.",
    );
    expect(risky).toContain(
      "Risk is critical: review with the flag owner before approving cleanup.",
    );
    expect(risky.at(-1)).toBe(
      "Automatic cleanup is blocked: Risk level is above low; unknown code.",
    );
    const live = potentialImpact({
      ...base,
      usageSummary: {
        windowDays: 30,
        evaluationCount: 1500,
        environments: [
          {
            name: "production",
            evaluations: 1200,
            enabledEvaluations: 600,
            lastEvaluatedAt: daysAgo(1),
          },
          {
            name: "staging",
            evaluations: 300,
            enabledEvaluations: 300,
            lastEvaluatedAt: daysAgo(1),
          },
        ],
      },
    });
    expect(live).toContain(
      "Still evaluated in production with mixed values (1,200 evaluations in 30 days): removal changes live behaviour.",
    );
    expect(live).toContain(
      "Evaluated in production, staging; check every environment before removal.",
    );
  });

  it("orders timeline events newest first and includes triage and decisions", () => {
    const events = buildEvidenceTimeline({
      createdAt: daysAgo(20),
      branch: "main",
      referenceCount: 2,
      lastDetectedAt: daysAgo(1),
      usageSummary: {
        windowDays: 90,
        evaluationCount: 5,
        environments: [
          {
            name: "production",
            evaluations: 5,
            enabledEvaluations: 5,
            lastEvaluatedAt: daysAgo(60),
          },
        ],
      },
      status: "approved",
      statusChangedAt: daysAgo(0.5),
      statusReason: "ok",
      snoozedUntil: null,
      classificationOverride: {
        classification: "abandoned",
        reason: "Owner confirmed",
        at: daysAgo(3),
      },
      cleanupDecision: { decision: "approved", reason: "Go", at: daysAgo(0.5) },
      flagFirstSeenAt: daysAgo(400),
      classificationLabel: (c) => c.toUpperCase(),
    });
    expect(events.map((e) => e.title)).toEqual([
      "Cleanup approved",
      "Last detected in code",
      "Classification changed to ABANDONED",
      "Finding opened",
      "Last evaluated in production",
      "Flag first seen",
    ]);
    expect(events[1]!.detail).toBe("2 references on main");
  });
});

describe("finding draft enrichment", () => {
  const ref = (
    file: string,
    line: number,
    extra: Partial<ScannedReference> = {},
  ): ScannedReference => ({
    sourceFile: file,
    lineNumber: line,
    column: 5,
    codeSnippet: `if (ld.variation("x", false)) {`,
    language: "typescript",
    detectionMethod: "launchdarkly:variation",
    negated: false,
    conditionalKind: "if",
    ...extra,
  });

  it("deduplicates and orders references and maps conditional kinds", () => {
    const refs = toSourceReferences([
      ref("src/z.ts", 3),
      ref("src/a.ts", 9, { conditionalKind: "assignment" }),
      ref("src/z.ts", 3),
      ref("src/a.ts", 2),
    ]);
    expect(refs.map((r) => `${r.filePath}:${r.line}`)).toEqual([
      "src/a.ts:2",
      "src/a.ts:9",
      "src/z.ts:3",
    ]);
    expect(refs.map((r) => r.conditional)).toEqual([true, false, true]);
    expect(
      toSourceReferences(Array.from({ length: 80 }, (_, i) => ref("f.ts", i + 1))),
    ).toHaveLength(50);
  });

  it("summarizes usage, or returns null without usage data", () => {
    expect(summarizeUsage(null)).toBeNull();
    expect(summarizeUsage({ windowDays: 0, aggregates: [] })).toBeNull();
    const s = summarizeUsage({
      windowDays: 30,
      aggregates: [
        {
          environment: "staging",
          evaluations: 10,
          enabledEvaluations: 10,
          lastSeenAt: new Date(daysAgo(1)),
        },
        {
          environment: "production",
          evaluations: 90,
          enabledEvaluations: 0,
          lastSeenAt: new Date(daysAgo(4)),
        },
      ],
    });
    expect(s).toMatchObject({
      windowDays: 30,
      evaluationCount: 100,
      enabledEvaluations: 10,
      lastEvaluatedAt: new Date(daysAgo(1)),
    });
    expect(s!.environments.map((e) => e.name)).toEqual(["production", "staging"]);
  });

  it("puts references, languages, methods, environments and evidence on the draft", () => {
    const result = {
      flagKey: "x",
      classification: "abandoned",
      score: 72,
      confidence: 0.8,
      reasonCodes: ["INACTIVE"],
      explanation: "Last evaluated long ago.",
      recommendedAction: "review_and_remove",
      riskLevel: "medium",
      evidence: [{ kind: "usage", label: "Last evaluated", value: "120 days ago" }],
      automaticCleanupSafe: false,
      requiresManualReview: true,
      safetyBlockers: ["RISK_NOT_LOW"],
      breakdown: [],
      permanentState: "disabled",
    } as unknown as HealthResult;
    const at = new Date(daysAgo(0));
    const draft = healthToFindingDraft(result, {
      repositoryId: "web",
      branch: "main",
      references: [
        ref("src/a.ts", 1),
        ref("svc/b.go", 4, { language: "go", detectionMethod: "unleash:isEnabled" }),
      ],
      usage: {
        windowDays: 30,
        aggregates: [
          {
            environment: "production",
            evaluations: 4,
            enabledEvaluations: 0,
            lastSeenAt: new Date(daysAgo(120)),
          },
        ],
      },
      detectedAt: at,
      aiSummary: "Advisory text",
    })!;
    expect(draft).toMatchObject({
      type: "dead_branch",
      referenceCount: 2,
      languages: ["go", "typescript"],
      detectionMethods: ["launchdarkly:variation", "unleash:isEnabled"],
      environments: ["production"],
      lastDetectedAt: at,
      lastUsageDate: new Date(daysAgo(120)),
      safetyBlockers: ["RISK_NOT_LOW"],
      permanentState: "disabled",
      evidenceItems: [{ kind: "usage", label: "Last evaluated", value: "120 days ago" }],
      aiSummary: "Advisory text",
    });
    expect(
      healthToFindingDraft({ ...result, classification: "active" } as HealthResult, {
        repositoryId: "web",
        branch: "main",
      }),
    ).toBeNull();
  });
});
