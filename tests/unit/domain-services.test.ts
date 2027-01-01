import { beforeEach, describe, expect, it } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { UnsupportedQueryError } from "@/domain/data/repositories";
import type { FindingDraft } from "@/domain/models";
import { actors, connectRepo, ORG, OTHER_ORG, setup } from "../support/seed";

let ctx: ReturnType<typeof setup>;
beforeEach(() => {
  ctx = setup();
});

const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const auditActions = async () =>
  (await ctx.store.query(orgCollection(ORG, "auditLogs"))).map((s) => s.data.action);

describe("RepositoryService", () => {
  it("lets admins connect a repository with a deterministic id, organizationId and audit entry", async () => {
    const id = await connectRepo(ctx.services);
    const repo = await ctx.services.repos.repositories.get(ORG, id);
    expect(repo?.data).toMatchObject({
      organizationId: ORG,
      fullName: "acme/web",
      status: "active",
      trackedBranches: ["develop"],
      flagCount: 0,
    });
    expect(repo?.data.createdAt).toBeInstanceOf(Date);
    expect(await auditActions()).toEqual(["repository.connected"]);
  });

  it("restricts connecting to admins and rejects duplicates", async () => {
    const input = { provider: "github", owner: "acme", name: "api" };
    await expectCode(
      ctx.services.repositories.connect(actors.maintainer, ORG, input),
      "permission-denied",
    );
    await expectCode(
      ctx.services.repositories.connect(actors.outsider, ORG, input),
      "permission-denied",
    );
    await ctx.services.repositories.connect(actors.admin, ORG, input);
    await expectCode(ctx.services.repositories.connect(actors.admin, ORG, input), "conflict");
  });

  it("archives instead of deleting", async () => {
    const id = await connectRepo(ctx.services);
    await ctx.services.repositories.archive(actors.admin, ORG, id);
    expect((await ctx.services.repos.repositories.get(ORG, id))?.data.status).toBe("archived");
  });
});

describe("FlagService", () => {
  it("creates flags from observations and merges later observations idempotently", async () => {
    const first = await ctx.services.flags.recordObservations(ORG, [
      { key: "checkout.v2", repositoryId: "r1", branch: "main", referenceCount: 3, source: "scan" },
      { key: "checkout.v2", repositoryId: "r2", branch: "main", referenceCount: 1, source: "scan" },
      {
        key: "search.beta",
        environment: "production",
        lastUsageDate: new Date("2026-01-01"),
        source: "import",
      },
    ]);
    expect(first).toMatchObject({ created: 2, updated: 0 });

    const flag = (await ctx.services.repos.flags.getByKey(ORG, "checkout.v2"))!.data;
    expect(flag).toMatchObject({
      organizationId: ORG,
      repositoryIds: ["r1", "r2"],
      referenceCount: 4,
      status: "active",
    });

    await ctx.services.flags.curate(actors.maintainer, ORG, flagIdForKey("checkout.v2"), {
      description: "New checkout",
      classification: "release",
    });
    const second = await ctx.services.flags.recordObservations(ORG, [
      {
        key: "checkout.v2",
        repositoryId: "r1",
        branch: "develop",
        referenceCount: 2,
        source: "scan",
      },
    ]);
    expect(second).toMatchObject({ created: 0, updated: 1 });
    const merged = (await ctx.services.repos.flags.getByKey(ORG, "checkout.v2"))!.data;
    expect(merged).toMatchObject({
      repositoryIds: ["r1", "r2"],
      branches: ["main", "develop"],
      referenceCount: 2,
      description: "New checkout",
      classification: "release",
    });
  });

  it("splits large observation sets into ≤500-write batches", async () => {
    const observations = Array.from({ length: 1200 }, (_, i) => ({
      key: `flag.${i}`,
      source: "scan" as const,
    }));
    const result = await ctx.services.flags.recordObservations(ORG, observations);
    expect(result).toEqual({ created: 1200, updated: 0, batches: 3 });
    expect(ctx.store.commits.filter((c) => c.kind === "batch").map((c) => c.writes)).toEqual([
      500, 500, 200,
    ]);
  });

  it("restricts curation to maintainers", async () => {
    await ctx.services.flags.recordObservations(ORG, [{ key: "a", source: "manual" }]);
    await expectCode(
      ctx.services.flags.curate(actors.viewer, ORG, flagIdForKey("a"), { name: "x" }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.flags.curate(actors.outsider, ORG, flagIdForKey("a"), { name: "x" }),
      "permission-denied",
    );
  });
});

describe("FindingService", () => {
  const draft = (overrides: Partial<FindingDraft> = {}): FindingDraft => ({
    flagKey: "checkout.v2",
    repositoryId: "r1",
    branch: "main",
    type: "stale_flag",
    classification: "safe_to_remove",
    risk: "low",
    score: 80,
    explanation: "Not evaluated in 90 days and fully rolled out.",
    ...overrides,
  });
  const idOf = (d = draft()) =>
    findingIdFor(d.type, flagIdForKey(d.flagKey), d.repositoryId, d.branch);

  const setStatus = (status: string, extra: Record<string, unknown> = {}) =>
    ctx.store.runTransaction(async (tx) =>
      tx.update(ctx.services.repos.findings.ref(ORG, idOf()), { status, ...extra } as never),
    );

  it("records drafts idempotently and keeps triage state across re-scans", async () => {
    expect(await ctx.services.findings.recordDrafts(ORG, [draft()])).toMatchObject({ created: 1 });
    await ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "review" });
    expect(await ctx.services.findings.recordDrafts(ORG, [draft({ score: 90 })])).toMatchObject({
      created: 0,
      updated: 1,
    });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data).toMatchObject({
      status: "reviewed",
      score: 90,
      organizationId: ORG,
    });
  });

  it("reopens resolved findings and expired snoozes when detected again, keeping active snoozes", async () => {
    await ctx.services.findings.recordDrafts(ORG, [draft()]);
    await setStatus("resolved");
    expect(await ctx.services.findings.recordDrafts(ORG, [draft()])).toMatchObject({ reopened: 1 });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data.status).toBe("open");

    await setStatus("snoozed", { snoozedUntil: new Date(Date.now() + 86_400_000) });
    expect(await ctx.services.findings.recordDrafts(ORG, [draft()])).toMatchObject({ reopened: 0 });
    await setStatus("snoozed", { snoozedUntil: new Date(Date.now() - 1000) });
    expect(await ctx.services.findings.recordDrafts(ORG, [draft()])).toMatchObject({ reopened: 1 });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data).toMatchObject({
      status: "open",
      snoozedUntil: null,
    });
  });

  it("validates transitions, reasons, snooze dates and permissions", async () => {
    await ctx.services.findings.recordDrafts(ORG, [draft({ healthClassification: "abandoned" })]);
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "ignore" }),
      "invalid-argument",
    );
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "ignore", reason: "x" }),
      "invalid-argument",
    );
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
        action: "snooze",
        until: new Date(Date.now() - 1000),
      }),
      "invalid-argument",
    );
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
        action: "snooze",
        until: new Date(Date.now() + 400 * 86_400_000),
      }),
      "invalid-argument",
    );
    await expectCode(
      ctx.services.findings.act(actors.viewer, ORG, idOf(), { action: "review" }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.findings.act(actors.viewer, ORG, idOf(), { action: "approve_cleanup" }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.findings.act(actors.outsider, ORG, idOf(), { action: "review" }),
      "permission-denied",
    );

    await ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
      action: "ignore",
      reason: "Permanent kill switch",
    });
    // ignored → approved is not a valid transition; reopen first.
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "approve_cleanup" }),
      "conflict",
    );
    await ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "reopen" });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data).toMatchObject({
      status: "open",
      statusReason: null,
    });
  });

  it("snoozes until a date, and re-snoozing moves the date", async () => {
    await ctx.services.findings.recordDrafts(ORG, [draft()]);
    const until = new Date(Date.now() + 7 * 86_400_000);
    await ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
      action: "snooze",
      until: until.toISOString(),
    });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data).toMatchObject({
      status: "snoozed",
      snoozedUntil: until,
    });
    const later = new Date(Date.now() + 14 * 86_400_000);
    expect(
      await ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
        action: "snooze",
        until: later,
      }),
    ).toEqual({ status: "snoozed", changed: true });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data.snoozedUntil).toEqual(later);
    expect(
      await ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "reopen" }),
    ).toEqual({ status: "open", changed: true });
    expect((await ctx.services.repos.findings.get(ORG, idOf()))?.data.snoozedUntil).toBeNull();
  });

  it("approves cleanup only for eligible classifications and records the decision with an audit entry", async () => {
    await ctx.services.findings.recordDrafts(ORG, [draft({ healthClassification: "high_risk" })]);
    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "approve_cleanup" }),
      "conflict",
    );

    // A human override makes it eligible; the deterministic value is kept.
    await expectCode(
      ctx.services.findings.overrideClassification(actors.viewer, ORG, idOf(), {
        classification: "abandoned",
        reason: "Owner confirmed",
      }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.findings.overrideClassification(actors.maintainer, ORG, idOf(), {
        classification: "abandoned",
        reason: "",
      }),
      "invalid-argument",
    );
    await ctx.services.findings.overrideClassification(actors.maintainer, ORG, idOf(), {
      classification: "abandoned",
      reason: "Owner confirmed it is dead",
    });
    let f = (await ctx.services.repos.findings.get(ORG, idOf()))!.data;
    expect(f.healthClassification).toBe("high_risk");
    expect(f.classificationOverride).toMatchObject({
      classification: "abandoned",
      reason: "Owner confirmed it is dead",
      by: "maint",
    });

    expect(
      await ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
        action: "approve_cleanup",
        note: "Go",
      }),
    ).toEqual({ status: "approved", changed: true });
    // Repeating is a no-op.
    expect(
      await ctx.services.findings.act(actors.maintainer, ORG, idOf(), {
        action: "approve_cleanup",
      }),
    ).toEqual({ status: "approved", changed: false });
    f = (await ctx.services.repos.findings.get(ORG, idOf()))!.data;
    expect(f).toMatchObject({
      status: "approved",
      statusChangedBy: "maint",
      cleanupDecision: { decision: "approved", reason: "Go", by: "maint" },
    });

    // Re-scans keep the override and the decision.
    await ctx.services.findings.recordDrafts(ORG, [
      draft({ healthClassification: "high_risk", score: 70 }),
    ]);
    f = (await ctx.services.repos.findings.get(ORG, idOf()))!.data;
    expect(f).toMatchObject({
      status: "approved",
      score: 70,
      classificationOverride: { classification: "abandoned" },
    });

    await expectCode(
      ctx.services.findings.act(actors.maintainer, ORG, idOf(), { action: "reject_cleanup" }),
      "invalid-argument",
    );
    await ctx.services.findings.act(actors.admin, ORG, idOf(), {
      action: "reject_cleanup",
      reason: "Still used by mobile",
    });
    f = (await ctx.services.repos.findings.get(ORG, idOf()))!.data;
    expect(f.cleanupDecision).toMatchObject({
      decision: "rejected",
      reason: "Still used by mobile",
      by: "admin",
    });

    // Restoring the deterministic classification clears the override.
    await ctx.services.findings.overrideClassification(actors.maintainer, ORG, idOf(), {
      classification: null,
      reason: "Back to analysis",
    });
    expect(
      (await ctx.services.repos.findings.get(ORG, idOf()))!.data.classificationOverride,
    ).toBeNull();

    expect(await auditActions()).toEqual(
      expect.arrayContaining([
        "finding.classification_changed",
        "cleanup.approved",
        "cleanup.rejected",
      ]),
    );
  });

  it("bulk-triages in batches, skipping invalid transitions, with one audit entry", async () => {
    const drafts = Array.from({ length: 600 }, (_, i) => draft({ flagKey: `f.${i}` }));
    await ctx.services.findings.recordDrafts(ORG, drafts);
    const ids = drafts.map((d) => idOf(d));
    await ctx.services.findings.act(actors.maintainer, ORG, ids[0]!, {
      action: "ignore",
      reason: "Kept on purpose",
    });

    await expectCode(
      ctx.services.findings.bulkTriage(actors.maintainer, ORG, ids, "ignored"),
      "invalid-argument",
    );
    const result = await ctx.services.findings.bulkTriage(
      actors.maintainer,
      ORG,
      [...ids, "missing"],
      "reviewed",
    );
    expect(result.updated).toHaveLength(599);
    expect(result.skipped).toEqual([ids[0], "missing"]);
    expect((await auditActions()).filter((a) => a === "findings.bulk_updated")).toHaveLength(1);
  });
});

describe("CommentService", () => {
  it("lets any member comment on existing targets and only authors edit", async () => {
    await ctx.services.flags.recordObservations(ORG, [{ key: "a", source: "manual" }]);
    const target = { targetType: "flag", targetId: flagIdForKey("a") };
    const { commentId } = await ctx.services.comments.add(actors.viewer, ORG, {
      ...target,
      body: "Is this still used?",
    });
    await expectCode(
      ctx.services.comments.add(actors.viewer, ORG, {
        targetType: "flag",
        targetId: "missing",
        body: "x",
      }),
      "not-found",
    );
    await expectCode(
      ctx.services.comments.add(actors.outsider, ORG, { ...target, body: "hi" }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.comments.edit(actors.maintainer, ORG, commentId, "edited"),
      "permission-denied",
    );
    await ctx.services.comments.edit(actors.viewer, ORG, commentId, "Edited question");
    expect((await ctx.services.repos.comments.get(ORG, commentId))?.data).toMatchObject({
      body: "Edited question",
      authorUid: "viewer",
    });
    await expectCode(
      ctx.services.comments.remove(actors.maintainer, ORG, commentId),
      "permission-denied",
    );
    await ctx.services.comments.remove(actors.admin, ORG, commentId);
    expect(await ctx.services.repos.comments.get(ORG, commentId)).toBeNull();
  });
});

describe("SettingsService", () => {
  it("returns defaults, validates merged updates and restricts writes to admins", async () => {
    expect((await ctx.services.settings.get(actors.viewer, ORG, "general")).staleAfterDays).toBe(
      30,
    );
    await expectCode(
      ctx.services.settings.update(actors.maintainer, ORG, "general", { staleAfterDays: 60 }),
      "permission-denied",
    );
    await expectCode(
      ctx.services.settings.update(actors.admin, ORG, "general", { staleAfterDays: 1 }),
      "invalid-argument",
    );
    const next = await ctx.services.settings.update(actors.admin, ORG, "general", {
      staleAfterDays: 60,
    });
    expect(next).toMatchObject({
      staleAfterDays: 60,
      environments: ["development", "staging", "production"],
    });
    expect(await auditActions()).toEqual(["settings.updated"]);
  });
});

describe("repositories and isolation", () => {
  it("never reads another organization's documents", async () => {
    await ctx.services.flags.recordObservations(ORG, [{ key: "secret", source: "manual" }]);
    expect((await ctx.services.repos.flags.listFiltered(OTHER_ORG)).items).toEqual([]);
    expect(await ctx.services.repos.flags.getByKey(OTHER_ORG, "secret")).toBeNull();
  });

  it("paginates with cursors in index order", async () => {
    await ctx.services.flags.recordObservations(
      ORG,
      Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, source: "manual" as const })),
    );
    const p1 = await ctx.services.repos.flags.listFiltered(ORG, { status: "active" }, "newest", {
      limit: 2,
    });
    const p2 = await ctx.services.repos.flags.listFiltered(ORG, { status: "active" }, "newest", {
      limit: 2,
      cursor: p1.nextCursor,
    });
    const p3 = await ctx.services.repos.flags.listFiltered(ORG, { status: "active" }, "newest", {
      limit: 2,
      cursor: p2.nextCursor,
    });
    expect([...p1.items, ...p2.items, ...p3.items].map((s) => s.data.key).sort()).toEqual([
      "k0",
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
    expect(p3.nextCursor).toBeNull();
  });

  it("rejects query shapes without an index", async () => {
    await expect(
      ctx.services.repos.flags.list(ORG, {
        equals: { status: "active", risk: "high", classification: "release" },
      }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
  });
});
