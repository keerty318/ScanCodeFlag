// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { orgCollection, orgDoc } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import type { RepositorySource } from "@/domain/detection/sources";
import type { FindingDraft } from "@/domain/models";
import { isSafeRepoPath } from "@/domain/patches/paths";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { createDomainServices } from "@/domain/services";
import {
  SKIPPED_PATCH_CHECKS,
  type PatchArtifact,
} from "@/domain/services/patch-service";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, connectRepo, ORG, OTHER_ORG } from "../support/seed";

/**
 * Phase 5: base commits, stale bases, artifact integrity, unsafe paths,
 * concurrent requests, reported-but-skipped checks and authorization.
 */

const NOW = new Date("2026-08-01T12:00:00Z");
const SCAN_SHA = "5ca7000000000000000000000000000000000000";
const HEAD_SHA = "4ead000000000000000000000000000000000000";
const CHECKOUT = [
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
].join("\n");

let store: MemoryDataStore;
let services: ReturnType<typeof createDomainServices>;
let repositoryId: string;
let branchFiles: Record<string, string>;
let head: string;
let opened: string[];

const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const findingId = () =>
  findingIdFor("fully_rolled_out", flagIdForKey("new_checkout"), repositoryId, "main");
const patchDoc = async (id: string) => (await services.repos.patches.get(ORG, id))!.data;
const actions = async () =>
  (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);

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

function draft(scanId: string, overrides: Partial<FindingDraft> = {}): FindingDraft {
  return {
    flagKey: "new_checkout",
    repositoryId,
    branch: "main",
    scanId,
    type: "fully_rolled_out",
    classification: "review_required",
    risk: "low",
    score: 82,
    explanation: "Served ON for 100% of production evaluations for 60 days.",
    healthClassification: "abandoned",
    confidence: 0.9,
    permanentState: "enabled",
    referenceCount: 1,
    sourceReferences: [
      {
        filePath: "src/checkout.ts",
        line: 5,
        column: 7,
        snippet: "isEnabled(...)",
        language: "typescript",
        detectionMethod: "generic:isEnabled",
        negated: false,
        conditional: true,
        inTest: false,
      },
    ],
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

async function setupFinding(overrides: Partial<FindingDraft> = {}) {
  // A real scan record whose pinned commit is SCAN_SHA.
  const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
  const path = orgDoc(ORG, "scans", scanId).path;
  store.docs.set(path, { ...(store.docs.get(path) as object), commitSha: SCAN_SHA });
  await services.flags.recordObservations(ORG, [
    { key: "new_checkout", repositoryId, branch: "main", referenceCount: 1, source: "scan" },
  ]);
  await services.findings.recordDrafts(ORG, [draft(scanId, overrides)]);
  await services.findings.act(actors.maintainer, ORG, findingId(), { action: "approve_cleanup" });
  return scanId;
}

beforeEach(async () => {
  store = new MemoryDataStore(() => NOW);
  branchFiles = { "src/checkout.ts": CHECKOUT };
  head = HEAD_SHA;
  opened = [];
  // The branch head can move between generation and approval; a commit SHA pins the content read at generation.
  const pinned = new Map<string, Record<string, string>>();
  const sources: ScanSourceFactory = {
    async open(_org, _repo, ref) {
      opened.push(ref);
      const snapshot = ref === "main" ? { ...branchFiles } : (pinned.get(ref) ?? {});
      if (ref === "main") pinned.set(head, snapshot);
      const source: RepositorySource = {
        listFiles: async () =>
          Object.keys(snapshot).map((p) => ({ path: p, size: snapshot[p]!.length })),
        readFile: async (p) => snapshot[p] ?? null,
        revision: async () => (ref === "main" ? head : ref),
      };
      return source;
    },
  };
  services = createDomainServices(store, null, () => NOW, new InMemoryScanQueue(), sources);
  for (const [uid, role] of [
    ["admin", "admin"],
    ["maint", "maintainer"],
    ["maint2", "maintainer"],
    ["viewer", "viewer"],
  ] as const)
    addMember(ORG, uid, role);
  addMember(OTHER_ORG, "outsider", "admin");
  repositoryId = await connectRepo(services);
});

describe("a valid patch", () => {
  it("is read from one recorded commit, keeps a reviewable diff, and reports the checks it didn't run", async () => {
    await setupFinding();
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect(status).toBe("ready");
    const patch = await patchDoc(patchId);
    expect(patch).toMatchObject({
      baseCommitSha: HEAD_SHA,
      scanCommitSha: SCAN_SHA,
      findingId: findingId(),
      repositoryId,
      generatedBy: actors.maintainer.uid,
    });
    // The branch name was used once, to resolve the commit; every file was read at that commit.
    expect(opened).toEqual(["main", HEAD_SHA]);
    expect(patch.diff).toContain('-  if (isEnabled("new_checkout")) {');
    expect(patch.validation.passed).toBe(true);
    expect(patch.validation.skipped.map((c) => c.code)).toEqual(
      SKIPPED_PATCH_CHECKS.map((c) => c.code),
    );
    // Firestore holds the diff, hashes and fingerprint only; the full new content is
    // rebuilt from the pinned commit when needed (no file storage).
    expect(JSON.stringify(patch)).not.toContain("newCheckout();\n}");
    expect(patch.artifact).toMatchObject({ path: "" });
    const artifact = await services.patches.loadArtifact(ORG, patchId, patch);
    expect(artifact).toMatchObject({ baseCommitSha: HEAD_SHA, findingId: findingId() });
    expect(opened.slice(-1)).toEqual([HEAD_SHA]); // rebuilt from the commit, never the moving branch
  });

  it("warns, without blocking, when the branch moved since the scan", async () => {
    await setupFinding();
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect((await patchDoc(patchId)).warnings).toEqual([
      expect.objectContaining({
        code: "BASE_MOVED_SINCE_SCAN",
        message: expect.stringMatching(/scanned 5ca7000, now 4ead000/),
      }),
    ]);
  });
});

describe("stale bases", () => {
  it("refuses approval when a changed file moved on the branch after generation, and records nothing", async () => {
    await setupFinding();
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    branchFiles["src/checkout.ts"] = CHECKOUT.replace("oldCheckout();", "oldCheckout(); // hotfix");
    head = "beef000000000000000000000000000000000000";
    await expect(
      services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringMatching(
        /src\/checkout\.ts changed on main since this patch was generated/,
      ),
    });
    expect((await patchDoc(patchId)).status).toBe("ready");
    expect(await actions()).not.toContain("patch.approved");
  });

  it("approves when the branch moved but the patched files are unchanged", async () => {
    await setupFinding();
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    branchFiles["README.md"] = "unrelated change";
    head = "beef000000000000000000000000000000000000";
    await services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true });
    expect((await patchDoc(patchId)).status).toBe("approved");
  });
});

describe("change-set integrity (tampered review records)", () => {
  async function readyPatch() {
    await setupFinding();
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    const patch = await patchDoc(patchId);
    const artifact = await services.patches.loadArtifact(ORG, patchId, patch);
    return { patchId, patch, artifact };
  }
  /** Rewrites the stored review record, as someone with Firestore write access would. */
  function tamper(patchId: string, change: (doc: Record<string, unknown>) => Record<string, unknown>) {
    const path = orgDoc(ORG, "patches", patchId).path;
    store.docs.set(path, change(store.docs.get(path)!));
  }
  const fingerprintOf = (artifact: PatchArtifact) => {
    const bytes = new TextEncoder().encode(JSON.stringify(artifact));
    return { path: "", sha256: sha256(bytes), size: bytes.length };
  };

  it("refuses a record that adds a file outside the reviewed patch", async () => {
    const { patchId, patch } = await readyPatch();
    const extra = { ...patch.files[0]!, path: "src/other.ts" };
    tamper(patchId, (doc) => ({ ...doc, files: [...patch.files, extra], approvedFiles: [...patch.approvedFiles, "src/other.ts"] }));
    await expectCode(
      services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
  });

  it("refuses a fingerprint for different content than the analysed commit produces", async () => {
    const { patchId, artifact } = await readyPatch();
    const evil = "export function checkout() { stealCookies(); }\n";
    const forged = { ...artifact, files: artifact.files.map((f) => ({ ...f, updated: evil, updatedSha256: sha256(evil) })) };
    tamper(patchId, (doc) => ({ ...doc, artifact: fingerprintOf(forged) }));
    await expectCode(
      services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
  });

  it("refuses an unsafe path, another finding, or another commit", async () => {
    const { patchId, patch } = await readyPatch();
    tamper(patchId, (doc) => ({ ...doc, files: patch.files.map((f) => ({ ...f, path: "../../etc/passwd" })), approvedFiles: ["../../etc/passwd"] }));
    await expectCode(
      services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true }),
      "conflict",
    );
    tamper(patchId, () => ({ ...patch, findingId: "someone-elses-finding" }) as unknown as Record<string, unknown>);
    await expectCode(services.patches.loadArtifact(ORG, patchId, await patchDoc(patchId)), "conflict");
    tamper(patchId, () => ({ ...patch, baseCommitSha: SCAN_SHA }) as unknown as Record<string, unknown>);
    await expectCode(services.patches.loadArtifact(ORG, patchId, await patchDoc(patchId)), "conflict");
  });
});

describe("unsafe paths", () => {
  it.each([
    "../etc/passwd",
    "/etc/passwd",
    "src/../../x.ts",
    "C:/x.ts",
    "src\\x.ts",
    ".git/config",
    "src//x.ts",
    "src/./x.ts",
  ])("rejects %s", (p) => {
    expect(isSafeRepoPath(p)).toBe(false);
  });

  it("accepts ordinary repository paths", () => {
    for (const p of [
      "src/checkout.ts",
      "apps/web/.env.example",
      "a/b/c.d.tsx",
      ".github/workflows/ci.yml",
    ])
      expect(isSafeRepoPath(p), p).toBe(true);
  });

  it("blocks a patch whose finding points at an unsafe path, without reading the repository", async () => {
    await setupFinding({
      sourceReferences: [
        {
          filePath: "../secrets.ts",
          line: 1,
          column: 1,
          snippet: "x",
          language: "typescript",
          detectionMethod: "generic:isEnabled",
          negated: false,
          conditional: true,
          inTest: false,
        },
      ],
    });
    opened = [];
    const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect(status).toBe("blocked");
    expect((await patchDoc(patchId)).blockers.map((b) => b.code)).toContain("UNSAFE_PATH");
    expect(opened).toEqual([]);
  });
});

describe("duplicate requests and authorization", () => {
  // Concurrent requests are tested against the Firestore emulator (tests/emulator/persistence.test.ts):
  // this in-memory store doesn't model transaction conflicts.
  it("a repeated request supersedes the earlier patch, leaving one active", async () => {
    await setupFinding();
    const first = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    const second = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    expect((await patchDoc(first.patchId)).status).toBe("superseded");
    expect((await patchDoc(second.patchId)).status).toBe("ready");
  });

  it("only maintainers of the organization can generate or approve", async () => {
    await setupFinding();
    await expectCode(
      services.patches.generate(actors.viewer, ORG, { findingId: findingId() }),
      "permission-denied",
    );
    await expectCode(
      services.patches.generate(actors.outsider, ORG, { findingId: findingId() }),
      "permission-denied",
    );
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    await expectCode(
      services.patches.approve(actors.viewer, ORG, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    await expectCode(
      services.patches.approve(actors.outsider, ORG, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    // The patch id doesn't exist in another organization.
    await expectCode(
      services.patches.approve(actors.outsider, OTHER_ORG, patchId, { reviewedDiff: true }),
      "not-found",
    );
  });
});
