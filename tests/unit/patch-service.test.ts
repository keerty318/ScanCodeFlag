// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import type { FindingDraft } from "@/domain/models";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { createDomainServices } from "@/domain/services";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, connectRepo, ORG, OTHER_ORG } from "../support/seed";
import { orgDoc } from "@/domain/data/collections";

const NOW = new Date("2026-08-01T12:00:00Z");
const FILES: Record<string, string> = {
  "src/checkout.ts": [
    'import { isEnabled } from "./flags";',
    'import { newCheckout, oldCheckout } from "./impl";',
    "",
    "export function checkout() {",
    '  if (isEnabled("new_checkout")) {',
    "    newCheckout();",
    "  } else {",
    "    oldCheckout();",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/banner.tsx": [
    'export const Banner = () => <div>{isEnabled("new_checkout") && <New />}</div>;',
    "",
  ].join("\n"),
  "src/alias.ts": ['const on = isEnabled("new_checkout");', "export default on;", ""].join("\n"),
  "src/other.ts": "export const unrelated = 1;\n",
};

let store: MemoryDataStore;
const COMMIT = "c".repeat(40);
let services: ReturnType<typeof createDomainServices>;
let readFile: ReturnType<typeof vi.fn>;
let opened: number;
let repositoryId: string;

const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

function addMember(org: string, uid: string, role: string) {
  store.docs.set(orgDoc(org, "members", uid).path, {
    organizationId: org,
    uid,
    role,
    email: `${uid}@acme.dev`,
    displayName: uid,
    joinedAt: NOW,
    invitedBy: null,
  });
}

function draft(overrides: Partial<FindingDraft> = {}): FindingDraft {
  return {
    flagKey: "new_checkout",
    repositoryId,
    branch: "main",
    scanId: "scan-1",
    type: "fully_rolled_out",
    classification: "review_required",
    risk: "low",
    score: 82,
    explanation: "Served ON for 100% of production evaluations for 60 days.",
    healthClassification: "abandoned",
    confidence: 0.9,
    permanentState: "enabled",
    referenceCount: 3,
    sourceReferences: ["src/checkout.ts", "src/banner.tsx", "src/alias.ts"].map((filePath, i) => ({
      filePath,
      line: i + 1,
      column: 1,
      snippet: "isEnabled(...)",
      language: "typescript",
      detectionMethod: "generic:isEnabled",
      negated: false,
      conditional: true,
    })),
    usageSummary: {
      windowDays: 60,
      evaluationCount: 5000,
      enabledEvaluations: 5000,
      lastEvaluatedAt: NOW,
      environments: [
        { name: "production", evaluations: 5000, enabledEvaluations: 5000, lastEvaluatedAt: NOW },
      ],
    },
    ...overrides,
  };
}

const findingId = () =>
  findingIdFor("fully_rolled_out", flagIdForKey("new_checkout"), repositoryId, "main");
const patchDoc = async (id: string) => (await services.repos.patches.get(ORG, id))!.data;
const audit = async () => (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data);

beforeEach(async () => {
  store = new MemoryDataStore(() => NOW);
  opened = 0;
  readFile = vi.fn(async (path: string) => FILES[path] ?? null);
  const sources: ScanSourceFactory = {
    async open() {
      opened++;
      const source = new InMemoryRepositorySource(FILES);
      return {
        listFiles: () => source.listFiles(),
        readFile,
        revision: async () => COMMIT,
      } as unknown as InMemoryRepositorySource;
    },
  };
  services = createDomainServices(store, null, () => NOW, undefined, sources);
  for (const [uid, role] of [
    ["admin", "admin"],
    ["maint", "maintainer"],
    ["maint2", "maintainer"],
    ["viewer", "viewer"],
  ] as const)
    addMember(ORG, uid, role);
  addMember(OTHER_ORG, "outsider", "admin");
  repositoryId = await connectRepo(services);
  await services.flags.recordObservations(ORG, [
    { key: "new_checkout", repositoryId, branch: "main", referenceCount: 3, source: "scan" },
  ]);
  await services.findings.recordDrafts(ORG, [draft()]);
});

describe("patch generation", () => {
  it("generates a reviewable patch for the approved files only, stores only its fingerprint, and audits", async () => {
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts", "src/banner.tsx"],
    });
    expect(status).toBe("ready");
    expect(readFile.mock.calls.map((c) => c[0]).sort()).toEqual([
      "src/banner.tsx",
      "src/checkout.ts",
    ]); // never src/alias.ts

    const p = await patchDoc(patchId);
    expect(p).toMatchObject({
      status: "ready",
      keptValue: true,
      flagKey: "new_checkout",
      approvedFiles: ["src/banner.tsx", "src/checkout.ts"],
      candidateFiles: ["src/alias.ts", "src/banner.tsx", "src/checkout.ts"],
      summary: { filesChanged: 2, filesSkipped: 0 },
      validation: { passed: true },
      generatedBy: "maint",
      findingScanId: "scan-1",
      engineVersion: "patch-engine-v1",
    });
    expect(p.diff).toContain("--- a/src/checkout.ts");
    expect(p.diff).toContain("+  newCheckout();");
    expect(p.diff).toContain('-  if (isEnabled("new_checkout")) {');
    expect(p.files.find((f) => f.path === "src/checkout.ts")!.removedImports.sort()).toEqual([
      "isEnabled",
      "oldCheckout",
    ]);

    // Only a fingerprint is stored (no file, no path); the contents are rebuilt from the pinned commit.
    expect(p.baseCommitSha).toBe(COMMIT);
    expect(p.artifact).toEqual({ path: "", sha256: expect.stringMatching(/^[0-9a-f]{64}$/), size: expect.any(Number) });
    const artifact = await services.patches.loadArtifact(ORG, patchId, p);
    expect(createHash("sha256").update(JSON.stringify(artifact)).digest("hex")).toBe(p.artifact!.sha256);
    expect(artifact.files.find((f) => f.path === "src/checkout.ts")!.updated).toBe(
      [
        'import { newCheckout } from "./impl";',
        "",
        "export function checkout() {",
        "  newCheckout();",
        "}",
        "",
      ].join("\n"),
    );

    expect((await audit()).find((a) => a.action === "patch.generated")).toMatchObject({
      actorUserId: "maint",
      metadata: { status: "ready", filesChanged: 2, filesSkipped: 0 },
    });
    // Generating never creates pull requests.
    expect(await store.query(orgCollection(ORG, "pullRequests"))).toEqual([]);
  });

  it("needs manual review when a selected file has an unsupported reference (and leaves it unchanged)", async () => {
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect(status).toBe("needs_review");
    const p = await patchDoc(patchId);
    const alias = p.files.find((f) => f.path === "src/alias.ts")!;
    expect(alias).toMatchObject({
      status: "skipped",
      additions: 0,
      deletions: 0,
      updatedSha256: null,
    });
    expect(alias.issues[0]!.code).toBe("UNSUPPORTED_REFERENCE");
    expect(p.diff).not.toContain("src/alias.ts");
  });

  it("rejects selecting files that don't reference the flag", async () => {
    await expectCode(
      services.patches.generate(actors.maintainer, ORG, {
        findingId: findingId(),
        files: ["src/other.ts"],
      }),
      "invalid-argument",
    );
    await expectCode(
      services.patches.generate(actors.maintainer, ORG, {
        findingId: findingId(),
        files: ["../../etc/passwd"],
      }),
      "invalid-argument",
    );
    await expectCode(
      services.patches.generate(actors.maintainer, ORG, { findingId: findingId(), files: [] }),
      "invalid-argument",
    );
  });

  it("records a blocked patch without reading the repository when safety gates fail", async () => {
    await services.findings.recordDrafts(ORG, [draft({ usageSummary: null, confidence: 0.5 })]);
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect(status).toBe("blocked");
    expect(opened).toBe(0);
    const p = await patchDoc(patchId);
    expect(p.blockers.map((b) => b.code).sort()).toEqual([
      "INCOMPLETE_USAGE_DATA",
      "LOW_CONFIDENCE",
    ]);
    expect(p).toMatchObject({ artifact: null, diff: "", files: [], keptValue: null });
  });

  it("blocks protected flag types and conflicting environments", async () => {
    await services.flags.curate(actors.maintainer, ORG, flagIdForKey("new_checkout"), {
      classification: "kill_switch",
    });
    await services.findings.recordDrafts(ORG, [
      draft({
        usageSummary: {
          windowDays: 60,
          evaluationCount: 6000,
          enabledEvaluations: 5300,
          lastEvaluatedAt: NOW,
          environments: [
            {
              name: "production",
              evaluations: 5000,
              enabledEvaluations: 5000,
              lastEvaluatedAt: NOW,
            },
            { name: "eu", evaluations: 1000, enabledEvaluations: 300, lastEvaluatedAt: NOW },
          ],
        },
      }),
    ]);
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect((await patchDoc(patchId)).blockers.map((b) => b.code).sort()).toEqual([
      "CONFLICTING_ENVIRONMENTS",
      "PROTECTED_FLAG_TYPE",
    ]);
  });

  it("limits the number of files per patch", async () => {
    await services.settings.update(actors.admin, ORG, "cleanup", { maxFilesPerPatch: 1 });
    const { status, patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts", "src/banner.tsx"],
    });
    expect(status).toBe("blocked");
    expect((await patchDoc(patchId)).blockers.map((b) => b.code)).toEqual(["TOO_MANY_FILES"]);
  });

  it("respects configured public API paths", async () => {
    await services.settings.update(actors.admin, ORG, "cleanup", {
      publicApiPaths: ["src/checkout.ts"],
    });
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts"],
    });
    expect(status).toBe("needs_review");
    expect((await patchDoc(patchId)).files[0]!.issues[0]!.code).toBe("PUBLIC_API_IMPACT");
  });

  it("supersedes earlier patches when regenerating", async () => {
    const first = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts"],
    });
    const second = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts"],
    });
    expect((await patchDoc(first.patchId)).status).toBe("superseded");
    expect((await patchDoc(second.patchId)).status).toBe("ready");
    const all = (await services.repos.patches.listForFinding(ORG, findingId())).items;
    expect(all.filter((p) => p.data.status !== "superseded").map((p) => p.id)).toEqual([
      second.patchId,
    ]);
  });

  it("requires a maintainer of the organization", async () => {
    await expectCode(
      services.patches.generate(actors.viewer, ORG, { findingId: findingId() }),
      "permission-denied",
    );
    await expectCode(
      services.patches.generate(actors.outsider, ORG, { findingId: findingId() }),
      "permission-denied",
    );
    await expectCode(
      services.patches.generate(actors.maintainer, ORG, { findingId: "missing" }),
      "not-found",
    );
  });

  it("fails clearly when repository access isn't configured", async () => {
    const noSources = createDomainServices(store, null, () => NOW);
    await expectCode(
      noSources.patches.generate(actors.maintainer, ORG, {
        findingId: findingId(),
        files: ["src/checkout.ts"],
      }),
      "unavailable",
    );
  });
});

describe("patch approval", () => {
  async function readyPatch() {
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
      files: ["src/checkout.ts"],
    });
    return patchId;
  }
  const approveCleanup = () =>
    services.findings.act(actors.maintainer, ORG, findingId(), { action: "approve_cleanup" });

  it("requires explicit confirmation, an approved cleanup, and records the decision", async () => {
    const patchId = await readyPatch();
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, {}),
      "invalid-argument",
    );
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: false }),
      "invalid-argument",
    );
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    ); // cleanup not approved yet

    await approveCleanup();
    await services.patches.approve(actors.maintainer2, ORG, patchId, {
      reviewedDiff: true,
      note: "Looks right",
    });
    const p = await patchDoc(patchId);
    expect(p).toMatchObject({ status: "approved", approvedBy: "maint2", approvedAt: NOW });
    expect((await audit()).find((a) => a.action === "patch.approved")).toMatchObject({
      actorUserId: "maint2",
      metadata: { note: "Looks right", artifactSha256: p.artifact!.sha256 },
    });
    await expectCode(
      services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
    // Approval never opens a pull request.
    expect(await store.query(orgCollection(ORG, "pullRequests"))).toEqual([]);
  });

  it("only approves ready patches", async () => {
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    }); // needs_review
    await approveCleanup();
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
  });

  it("refuses a patch whose rebuilt change doesn't match what was reviewed", async () => {
    const patchId = await readyPatch();
    await approveCleanup();
    const ref = services.repos.patches.ref(ORG, patchId).path;
    const original = store.docs.get(ref)!;

    // A tampered fingerprint.
    store.docs.set(ref, { ...original, artifact: { path: "", sha256: "0".repeat(64), size: 1 } });
    await expectCode(services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }), "conflict");

    // A tampered per-file record (the reviewed diff says something else).
    const files = (original.files as { path: string; updatedSha256: string | null }[]).map((f) => (f.path === "src/checkout.ts" ? { ...f, updatedSha256: "1".repeat(64) } : f));
    store.docs.set(ref, { ...original, files });
    await expectCode(services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }), "conflict");

    // A setting that changes the transformation since review.
    store.docs.set(ref, original);
    await services.settings.update(actors.admin, ORG, "cleanup", { publicApiPaths: ["src/checkout.ts"] });
    await expectCode(services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }), "conflict");
  });

  it("can't approve a patch whose files weren't read from a pinned commit", async () => {
    const unpinned = createDomainServices(store, null, () => NOW, undefined, {
      async open() {
        const source = new InMemoryRepositorySource(FILES);
        return { listFiles: () => source.listFiles(), readFile: (p: string) => source.readFile(p) } as unknown as InMemoryRepositorySource;
      },
    });
    const { patchId, status } = await unpinned.patches.generate(actors.maintainer, ORG, { findingId: findingId(), files: ["src/checkout.ts"] });
    expect(status).toBe("needs_review");
    const p = await patchDoc(patchId);
    expect(p).toMatchObject({ artifact: null, baseCommitSha: null });
    expect(p.warnings).toContainEqual(expect.objectContaining({ code: "NO_BASE_COMMIT" }));
  });

  it("refuses patches generated from an older analysis", async () => {
    const patchId = await readyPatch();
    await approveCleanup();
    await services.findings.recordDrafts(ORG, [draft({ scanId: "scan-2" })]);
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
  });

  it("enforces a distinct approver when the organization requires it", async () => {
    await services.settings.update(actors.admin, ORG, "general", { requireDistinctApprover: true });
    const patchId = await readyPatch();
    await approveCleanup();
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    await services.patches.approve(actors.admin, ORG, patchId, { reviewedDiff: true });
  });

  it("restricts approval and rejection to maintainers of the organization", async () => {
    const patchId = await readyPatch();
    await approveCleanup();
    await expectCode(
      services.patches.approve(actors.viewer, ORG, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    await expectCode(
      services.patches.approve(actors.outsider, ORG, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    await expectCode(
      services.patches.reject(actors.viewer, ORG, patchId, { reason: "nope nope" }),
      "permission-denied",
    );
  });

  it("rejects with a reason and audits; rejected patches can't be approved", async () => {
    const patchId = await readyPatch();
    await expectCode(
      services.patches.reject(actors.maintainer, ORG, patchId, { reason: "" }),
      "invalid-argument",
    );
    await services.patches.reject(actors.maintainer, ORG, patchId, {
      reason: "Mobile still reads this flag",
    });
    expect(await patchDoc(patchId)).toMatchObject({
      status: "rejected",
      rejectedBy: "maint",
      rejectionReason: "Mobile still reads this flag",
    });
    expect((await audit()).some((a) => a.action === "patch.rejected")).toBe(true);
    await approveCleanup();
    await expectCode(
      services.patches.approve(actors.maintainer, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
    await expectCode(
      services.patches.reject(actors.maintainer, ORG, patchId, { reason: "again again" }),
      "conflict",
    );
  });

  it("verifies artifacts on load", async () => {
    const patchId = await readyPatch();
    const artifact = await services.patches.loadArtifact(ORG, patchId, await patchDoc(patchId));
    expect(artifact).toMatchObject({
      schemaVersion: 1,
      patchId,
      organizationId: ORG,
      keptValue: true,
    });
    await expect(
      services.patches.loadArtifact(OTHER_ORG, patchId, await patchDoc(patchId)),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});
