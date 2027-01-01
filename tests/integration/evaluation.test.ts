// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { orgDoc } from "@/domain/data/collections";
import { evaluateReviews, verdictFor, type ReviewInput } from "@/domain/evaluation/evaluation";
import type { FindingDraft } from "@/domain/models";
import { actors, connectRepo, ORG, OTHER_ORG, setup } from "../support/seed";

/**
 * Review-based evaluation on real findings: the only labels are the team's
 * own decisions (review, approve/reject cleanup, change classification).
 * Nothing comes from sample data, and nothing is estimated.
 */

const NOW = new Date("2026-03-01T12:00:00Z");
let ctx: ReturnType<typeof setup>;
let repoId: string;

const draft = (flagKey: string, healthClassification: FindingDraft["healthClassification"], repositoryId = repoId): FindingDraft => ({
  flagKey,
  repositoryId,
  branch: "main",
  type: "stale_flag",
  classification: "review_required",
  risk: "medium",
  score: 60,
  explanation: "Not evaluated for 120 days.",
  healthClassification,
  languages: ["typescript"],
  detectionMethods: ["generic:isFeatureEnabled"],
  referenceCount: 1,
});

const idOf = async (flagKey: string) => {
  const all = await ctx.services.repos.findings.listAll(ORG, { sort: { field: "score", direction: "desc" } });
  return all.items.find((f) => f.data.flagKey === flagKey)!.id;
};

beforeEach(async () => {
  ctx = setup(() => NOW);
  repoId = await connectRepo(ctx.services);
});

describe("review verdicts", () => {
  const input = (over: Partial<ReviewInput>): ReviewInput => ({
    findingId: "f",
    flagKey: "k",
    repositoryId: "r",
    status: "open",
    predicted: "abandoned",
    override: null,
    reviewedAt: null,
    ...over,
  });

  it("uses only human decisions as labels", () => {
    expect(verdictFor(input({ status: "open" }))).toBeNull();
    expect(verdictFor(input({ status: "snoozed" }))).toBeNull();
    expect(verdictFor(input({ status: "ignored" }))).toBeNull();
    expect(verdictFor(input({ status: "reviewed" }))).toMatchObject({ verdict: "confirmed", actual: "abandoned", outcome: "TP" });
    expect(verdictFor(input({ status: "approved" }))).toMatchObject({ verdict: "confirmed", outcome: "TP" });
    expect(verdictFor(input({ status: "rejected" }))).toMatchObject({ verdict: "rejected", actual: null, outcome: "FP" });
    expect(verdictFor(input({ status: "open", override: "active" }))).toMatchObject({ verdict: "corrected", actual: "active", outcome: "FP" });
    expect(verdictFor(input({ predicted: "active", override: "unused" }))).toMatchObject({ verdict: "corrected", outcome: "FN" });
    expect(verdictFor(input({ predicted: "high_risk", status: "reviewed" }))).toMatchObject({ outcome: "TN" });
  });

  it("reports precision safely and never claims recall", () => {
    expect(evaluateReviews([]).stale).toEqual({ tp: 0, fp: 0, tn: 0, knownMisses: 0, precision: null });
    const r = evaluateReviews([
      input({ findingId: "a", status: "approved" }),
      input({ findingId: "b", status: "reviewed" }),
      input({ findingId: "c", status: "rejected" }),
      input({ findingId: "d", predicted: "active", override: "abandoned" }),
      input({ findingId: "e", status: "open" }),
    ]);
    expect(r).toMatchObject({ totalFindings: 5, unreviewed: 1, confirmed: 2, corrected: 1, rejected: 1 });
    expect(r.stale).toEqual({ tp: 2, fp: 1, tn: 0, knownMisses: 1, precision: 2 / 3 });
    expect(r).not.toHaveProperty("stale.recall");
    // Rejections have no known class, so they're excluded from the confusion matrix.
    expect(r.classification.total).toBe(3);
  });
});

describe("EvaluationService on persisted findings", () => {
  it("has nothing to report before any scan or review (no invented numbers)", async () => {
    const report = await ctx.services.evaluation.evaluate(ORG);
    expect(report).toMatchObject({ totalFindings: 0, reviewed: [], scans: [], stale: { precision: null } });
    expect(report.duration.count).toBe(0);
  });

  it("measures the analysis against the team's decisions, excluding unreviewed and legacy demo findings", async () => {
    // A leftover record of the removed demo mode, with a reviewed finding: must be ignored.
    const real = (await ctx.services.repos.repositories.get(ORG, repoId))!.data;
    ctx.store.docs.set(orgDoc(ORG, "repositories", "legacy-demo").path, {
      ...real,
      provider: "demo",
      demo: true,
      owner: "demo",
      name: "acme-storefront",
      fullName: "demo/acme-storefront",
    });
    await ctx.services.findings.recordDrafts(ORG, [
      draft("checkout.v2", "abandoned"),
      draft("pricing.old", "possibly_stale"),
      draft("search.beta", "abandoned"),
      draft("reports.v1", "unused"),
      draft("demo.new_checkout", "abandoned", "legacy-demo"),
    ]);
    await ctx.services.findings.act(actors.maintainer, ORG, await idOf("checkout.v2"), { action: "approve_cleanup" });
    await ctx.services.findings.act(actors.maintainer, ORG, await idOf("pricing.old"), { action: "reject_cleanup", reason: "Still used by the mobile app" });
    await ctx.services.findings.overrideClassification(actors.maintainer, ORG, await idOf("search.beta"), { classification: "active", reason: "Owner says it is live" });
    await ctx.services.findings.act(actors.maintainer, ORG, await idOf("demo.new_checkout"), { action: "review" });

    const report = await ctx.services.evaluation.evaluate(ORG);
    expect(report.totalFindings).toBe(4);
    expect(report.reviewed.map((r) => r.flagKey).sort()).toEqual(["checkout.v2", "pricing.old", "search.beta"]);
    expect(report).toMatchObject({ unreviewed: 1, confirmed: 1, rejected: 1, corrected: 1 });
    expect(report.stale).toMatchObject({ tp: 1, fp: 2, knownMisses: 0 });
    expect(report.stale.precision).toBeCloseTo(1 / 3);

    // Another organization sees nothing.
    expect((await ctx.services.evaluation.evaluate(OTHER_ORG)).totalFindings).toBe(0);
  });
});
