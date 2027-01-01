// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import type { FindingDraft } from "@/domain/models";
import { parseListFilters, queryRows } from "@/domain/dashboard/filters";
import { highlightCode, toHighlightLang } from "@/lib/highlight";
import { LIST_CAP, loadDashboard, loadFindingRows, loadFlagRows, loadRepositoryNames } from "@/lib/dashboard/queries";
import { toFindingDetail } from "@/lib/dashboard/views";
import { orgDoc } from "@/domain/data/collections";
import { actors, connectRepo, ORG, OTHER_ORG, setup } from "../support/seed";

const NOW = new Date("2026-03-01T12:00:00Z");
let ctx: ReturnType<typeof setup>;
let repoId: string;

const draft = (flagKey: string, overrides: Partial<FindingDraft> = {}): FindingDraft => ({
  flagKey,
  repositoryId: repoId,
  branch: "main",
  type: "stale_flag",
  classification: "review_required",
  risk: "medium",
  score: 60,
  explanation: "Not evaluated for 120 days.",
  healthClassification: "abandoned",
  languages: ["typescript"],
  detectionMethods: ["launchdarkly:variation"],
  referenceCount: 2,
  ...overrides,
});

beforeEach(async () => {
  ctx = setup(() => NOW);
  repoId = await connectRepo(ctx.services);
  await ctx.services.flags.recordObservations(ORG, [
    { key: "checkout.v2", repositoryId: repoId, branch: "main", referenceCount: 2, source: "scan" },
    { key: "search.beta", repositoryId: repoId, branch: "main", referenceCount: 5, source: "scan" },
    { key: "pricing.old", repositoryId: repoId, branch: "main", referenceCount: 1, source: "scan" },
  ]);
  await ctx.services.flags.recordHealth(ORG, [
    { flagKey: "checkout.v2", healthClassification: "abandoned", score: 70, risk: "medium", confidence: 0.8, languages: ["typescript"], detectionMethods: ["launchdarkly:variation"], evaluationCount: 0, scanId: "s1" },
    { flagKey: "search.beta", healthClassification: "active", score: 10, risk: "low", confidence: 0.9, languages: ["python"], detectionMethods: ["unleash:is_enabled"], evaluationCount: 900, scanId: "s1" },
    { flagKey: "pricing.old", healthClassification: "high_risk", score: 55, risk: "critical", confidence: 0.7, languages: ["go"], detectionMethods: ["generic:isFeatureEnabled"], evaluationCount: 3, scanId: "s1" },
    { flagKey: "not.a.flag", healthClassification: "unused", score: 99, risk: "low", confidence: 1, languages: [], detectionMethods: [], evaluationCount: 0, scanId: "s1" },
  ]);
  await ctx.services.findings.recordDrafts(ORG, [
    draft("checkout.v2", { score: 70 }),
    draft("pricing.old", { healthClassification: "high_risk", risk: "critical", score: 55, languages: ["go"] }),
  ]);
});

describe("dashboard loaders", () => {
  it("records flag health only for known flags and maps rows for lists", async () => {
    const { rows } = await loadFlagRows(ctx.services, ORG);
    expect(rows.map((r) => [r.key, r.classification, r.score])).toEqual([
      ["checkout.v2", "abandoned", 70],
      ["pricing.old", "high_risk", 55],
      ["search.beta", "active", 10],
    ]);
    expect(rows.find((r) => r.key === "search.beta")).toMatchObject({ languages: ["python"], evaluationCount: 900, lastScanAt: NOW.toISOString() });
  });

  it("loads findings with repository names, filters and sorts them", async () => {
    const names = await loadRepositoryNames(ctx.services, ORG);
    const { rows, truncated } = await loadFindingRows(ctx.services, ORG, names);
    expect(truncated).toBe(false);
    expect(rows.every((r) => r.repositoryName === "acme/web")).toBe(true);
    expect(queryRows(rows, parseListFilters({ language: "go" }), NOW).items.map((r) => r.key)).toEqual(["pricing.old"]);
    expect(queryRows(rows, parseListFilters({ sort: "risk" }), NOW).items.map((r) => r.key)).toEqual(["pricing.old", "checkout.v2"]);
  });

  it("computes dashboard metrics and reflects triage and overrides", async () => {
    let data = await loadDashboard(ctx.services, ORG, {}, NOW);
    expect(data.metrics).toMatchObject({ totalFlags: 3, highRisk: 1, cleanupOpportunities: 1, openFindings: 2 });
    expect(data.metrics.byClassification).toMatchObject({ abandoned: 1, active: 1, high_risk: 1 });
    expect(data.trend).toHaveLength(30);
    expect(data.latestScan).toBeNull();
    expect(data.topFindings.map((f) => f.key)).toEqual(["checkout.v2", "pricing.old"]);

    const pricingId = data.findingRows.find((f) => f.key === "pricing.old")!.id;
    await ctx.services.findings.overrideClassification(actors.maintainer, ORG, pricingId, { classification: "unused", reason: "Owner confirmed it is gone" });
    const checkoutId = data.findingRows.find((f) => f.key === "checkout.v2")!.id;
    await ctx.services.findings.act(actors.maintainer, ORG, checkoutId, { action: "ignore", reason: "Kept for audits" });

    data = await loadDashboard(ctx.services, ORG, {}, NOW);
    expect(data.metrics).toMatchObject({ cleanupOpportunities: 1, openFindings: 1 });
    expect(data.findingRows.find((f) => f.id === pricingId)).toMatchObject({ classification: "unused", deterministicClassification: "high_risk", overridden: true });

    // Scoped to a repository that has nothing.
    const empty = await loadDashboard(ctx.services, ORG, { repository: "other" }, NOW);
    expect(empty.metrics.totalFlags).toBe(0);
  });

  it("never returns another organization's data", async () => {
    const data = await loadDashboard(ctx.services, OTHER_ORG, {}, NOW);
    expect(data.metrics.totalFlags).toBe(0);
    expect(data.findingRows).toEqual([]);
  });

  it("pages through more than one query page", async () => {
    const keys = Array.from({ length: 130 }, (_, i) => `bulk.${String(i).padStart(3, "0")}`);
    await ctx.services.flags.recordObservations(ORG, keys.map((key) => ({ key, repositoryId: repoId, source: "scan" as const })));
    const { rows, truncated } = await loadFlagRows(ctx.services, ORG);
    expect(rows).toHaveLength(133);
    expect(truncated).toBe(false);
    expect(LIST_CAP).toBeGreaterThan(133);
    const capped = await ctx.services.repos.flags.listAll(ORG, { sort: { field: "score", direction: "desc" } }, 120);
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.items).toHaveLength(120);
  });

  it("serializes finding details with ISO dates", async () => {
    const snap = (await ctx.services.repos.findings.listAll(ORG, { sort: { field: "score", direction: "desc" } })).items[0]!;
    const view = toFindingDetail(snap.id, snap.data, "acme/web");
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
    expect(view.createdAt).toBe(NOW.toISOString());
  });
});

describe("records left by the removed demo mode", () => {
  beforeEach(async () => {
    const real = (await ctx.services.repos.repositories.get(ORG, repoId))!.data;
    ctx.store.docs.set(orgDoc(ORG, "repositories", "legacy-demo").path, {
      ...real,
      provider: "demo",
      demo: true,
      owner: "demo",
      name: "acme-storefront",
      fullName: "demo/acme-storefront",
    });
    await ctx.services.flags.recordObservations(ORG, [
      { key: "demo.old_banner", repositoryId: "legacy-demo", branch: "main", referenceCount: 1, source: "scan" },
      // A real flag that happens to be called demo.* is real data.
      { key: "demo.real_flag", repositoryId: repoId, branch: "main", referenceCount: 1, source: "scan" },
    ]);
    await ctx.services.findings.recordDrafts(ORG, [draft("demo.old_banner", { repositoryId: "legacy-demo", score: 99 })]);
  });

  it("are kept in the database but never listed or counted", async () => {
    expect(await ctx.services.repos.repositories.get(ORG, "legacy-demo")).not.toBeNull();
    const names = await loadRepositoryNames(ctx.services, ORG);
    expect([...names.values()]).toEqual(["acme/web"]);

    const flags = (await loadFlagRows(ctx.services, ORG)).rows.map((r) => r.key);
    expect(flags).not.toContain("demo.old_banner");
    expect(flags).toContain("demo.real_flag");

    const findings = (await loadFindingRows(ctx.services, ORG, names)).rows.map((r) => r.key);
    expect(findings).not.toContain("demo.old_banner");

    const data = await loadDashboard(ctx.services, ORG, {}, NOW);
    expect(data.findingRows.map((r) => r.key)).not.toContain("demo.old_banner");
    expect(data.flagRows.map((r) => r.key)).not.toContain("demo.old_banner");
    expect(data.topFindings.map((r) => r.key)).not.toContain("demo.old_banner");
    expect(data.metrics.totalFlags).toBe(4);
  });
});

describe("syntax highlighting", () => {
  it("maps detection languages and file extensions", () => {
    expect(toHighlightLang("typescript", "src/App.tsx")).toBe("tsx");
    expect(toHighlightLang("python", "a.py")).toBe("python");
    expect(toHighlightLang("cobol", "x.cbl")).toBe("text");
  });

  it("escapes source code so snippets can't inject markup", async () => {
    const html = await highlightCode(`if (flags["x"]) { el.innerHTML = "<script>alert(1)</script>"; }`, "javascript", "a.js");
    expect(html).toContain("<pre");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#x3C;script>");
    expect(html).toContain("--shiki-dark");
  });
});
