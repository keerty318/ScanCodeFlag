// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import type { Actor } from "@/domain/organizations/types";
import { createDomainServices } from "@/domain/services";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { actors, connectRepo, ORG, OTHER_ORG } from "../support/seed";
import { orgDoc } from "@/domain/data/collections";
import { InMemoryScanQueue } from "@/domain/scans/queue";

/**
 * Authorization matrix: every mutating domain operation, called by a viewer
 * and by an admin of ANOTHER organization, must be refused with
 * permission-denied and must not write anything (no data, no audit entry).
 */

const NOW = new Date("2026-10-05T12:00:00Z");
let store: MemoryDataStore;
let services: ReturnType<typeof createDomainServices>;
let repositoryId: string;

function addMember(org: string, actor: Actor, role: string) {
  store.docs.set(orgDoc(org, "members", actor.uid).path, {
    organizationId: org,
    uid: actor.uid,
    role,
    email: actor.email,
    displayName: actor.displayName,
    joinedAt: NOW,
    invitedBy: null,
  });
}

const findingId = () =>
  findingIdFor("stale_flag", flagIdForKey("checkout.v2"), repositoryId, "main");

beforeEach(async () => {
  store = new MemoryDataStore(() => NOW);
  services = createDomainServices(
    store,
    new MemoryFileStore(),
    () => NOW,
    new InMemoryScanQueue(),
    { open: async () => new InMemoryRepositorySource({}) },
  );
  addMember(ORG, actors.admin, "admin");
  addMember(ORG, actors.maintainer, "maintainer");
  addMember(ORG, actors.viewer, "viewer");
  addMember(OTHER_ORG, actors.outsider, "admin");
  repositoryId = await connectRepo(services);
  await services.flags.recordObservations(ORG, [
    { key: "checkout.v2", repositoryId, branch: "main", source: "scan" },
  ]);
  await services.findings.recordDrafts(ORG, [
    {
      flagKey: "checkout.v2",
      repositoryId,
      branch: "main",
      type: "stale_flag",
      classification: "review_required",
      risk: "low",
      score: 70,
      explanation: "Stale.",
    },
  ]);
  await services.comments.add(actors.viewer, ORG, {
    targetType: "finding",
    targetId: findingId(),
    body: "Viewer note",
  });
});

type Op = {
  name: string;
  run: (actor: Actor) => Promise<unknown>;
  /** viewers may do this (e.g. comment) */ viewerAllowed?: boolean;
};

const ops = (): Op[] => [
  {
    name: "repositories.connect",
    run: (a) =>
      services.repositories.connect(a, ORG, { provider: "github", owner: "acme", name: "api" }),
  },
  { name: "repositories.archive", run: (a) => services.repositories.archive(a, ORG, repositoryId) },
  { name: "scans.start", run: (a) => services.scans.start(a, ORG, { repositoryId }) },
  {
    name: "findings.act",
    run: (a) => services.findings.act(a, ORG, findingId(), { action: "review" }),
  },
  {
    name: "findings.approve_cleanup",
    run: (a) => services.findings.act(a, ORG, findingId(), { action: "approve_cleanup" }),
  },
  {
    name: "findings.overrideClassification",
    run: (a) =>
      services.findings.overrideClassification(a, ORG, findingId(), {
        classification: "unused",
        reason: "Owner says so",
      }),
  },
  {
    name: "findings.bulkTriage",
    run: (a) => services.findings.bulkTriage(a, ORG, [findingId()], "reviewed"),
  },
  {
    name: "flags.curate",
    run: (a) => services.flags.curate(a, ORG, flagIdForKey("checkout.v2"), { description: "x" }),
  },
  {
    name: "patches.generate",
    run: (a) => services.patches.generate(a, ORG, { findingId: findingId() }),
  },
  {
    name: "pullRequests.create",
    run: (a) =>
      services.pullRequests.create(a, ORG, {
        patchId: "p1",
        approve: true,
        confirmFlagKey: "checkout.v2",
      }),
  },
  {
    name: "settings.update",
    run: (a) => services.settings.update(a, ORG, "general", { staleAfterDays: 60 }),
  },
  {
    name: "usageImports.importFile",
    run: (a) =>
      services.usageImports.importFile(a, ORG, {
        fileName: "usage.csv",
        contentType: "text/csv",
        bytes: new TextEncoder().encode("flagKey,timestamp\na,2026-01-01\n"),
      }),
  },
  {
    name: "comments.add",
    run: (a) =>
      services.comments.add(a, ORG, { targetType: "finding", targetId: findingId(), body: "hi" }),
    viewerAllowed: true,
  },
];

const snapshot = () => JSON.stringify([...store.docs.entries()].sort());

describe("authorization matrix", () => {
  it("covers every mutating service", () => {
    const covered = new Set(ops().map((o) => o.name.split(".")[0]));
    for (const service of [
      "repositories",
      "scans",
      "findings",
      "flags",
      "patches",
      "pullRequests",
      "settings",
      "usageImports",
      "comments",
    ]) {
      expect(covered.has(service), service).toBe(true);
    }
  });

  for (const op of ops()) {
    it(`${op.name}: refuses admins of another organization and writes nothing`, async () => {
      const before = snapshot();
      await expect(op.run(actors.outsider)).rejects.toMatchObject({ code: "permission-denied" });
      expect(snapshot()).toBe(before);
    });

    if (!op.viewerAllowed) {
      it(`${op.name}: refuses viewers and writes nothing`, async () => {
        const before = snapshot();
        await expect(op.run(actors.viewer)).rejects.toMatchObject({ code: "permission-denied" });
        expect(snapshot()).toBe(before);
      });
    }
  }

  it("refuses unknown users entirely", async () => {
    const stranger = { uid: "nobody", email: "n@x.dev", displayName: "N" };
    for (const op of ops())
      await expect(op.run(stranger), op.name).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("only comment authors (or admins) edit/delete comments", async () => {
    const [comment] = await store.query(orgCollection(ORG, "comments"));
    await expect(
      services.comments.edit(actors.maintainer, ORG, comment!.id, "Rewritten"),
    ).rejects.toMatchObject({ code: "permission-denied" });
    await expect(
      services.comments.remove(actors.maintainer, ORG, comment!.id),
    ).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.comments.remove(actors.outsider, ORG, comment!.id)).rejects.toMatchObject(
      { code: "permission-denied" },
    );
    await services.comments.edit(actors.viewer, ORG, comment!.id, "Edited by author");
    await services.comments.remove(actors.admin, ORG, comment!.id);
    const actions = (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);
    expect(actions).toEqual(
      expect.arrayContaining(["comment.added", "comment.updated", "comment.deleted"]),
    );
  });

  it("audits flag curation", async () => {
    await services.flags.curate(actors.maintainer, ORG, flagIdForKey("checkout.v2"), {
      description: "Checkout v2",
    });
    const entry = (await store.query(orgCollection(ORG, "auditLogs"))).find(
      (a) => a.data.action === "flag.updated",
    )!.data;
    expect(entry).toMatchObject({
      actorUserId: "maint",
      resourceType: "flag",
      metadata: { flagKey: "checkout.v2", fields: "description" },
    });
  });

  it("isolates data across organizations even with guessed ids", async () => {
    // The outsider's org has no such finding/flag; ids from orgA don't resolve there either.
    await expect(
      services.findings.act(actors.outsider, OTHER_ORG, findingId(), { action: "review" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      services.flags.curate(actors.outsider, OTHER_ORG, flagIdForKey("checkout.v2"), {
        description: "x",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
  });
});
