// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding } from "@/domain/models";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { pullRequestIdForPatch } from "@/domain/services/pull-request-service";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { parseCsv } from "../support/csv";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { INITIAL_SHA, simulatedGitHub } from "../support/simulated-github";

/**
 * Approve → commit to a cleanup branch → pull request → "Merge into main" from
 * ScanCodeFlag, end to end with the production GitHub provider, scan pipeline
 * and services. GitHub is simulated over its HTTP API and enforces what real
 * GitHub enforces (merge pinned to the head SHA, mergeability, allowed merge
 * methods, branch protection, App permissions). No real repository is touched.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;

vi.mock("@/lib/integrations/registry", () => ({
  getRepositoryProvider: () => provider,
  isProviderConfigured: () => true,
}));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));
const { githubSources } = await import("@/lib/scans");
const { githubGateway } = await import("@/lib/integrations/git-gateway");

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true }),
  "src/index.ts": 'import { formatPrice } from "./money";\nconsole.log(formatPrice(5));\n',
  "src/money.ts": [
    'import { round } from "./math";',
    "",
    "export function formatPrice(n: number) {",
    "  return `$${round(n)}`;",
    "}",
    "",
    "/** Old helper, no longer used. */",
    "function legacyFormat(n: number) {",
    "  return String(n);",
    "}",
    "",
  ].join("\n"),
  "src/math.ts": "export const round = (n: number) => Math.round(n);\n",
  "src/orphan.ts": "export function orphan() {\n  return 1;\n}\n",
};

let services: ReturnType<typeof createDomainServices>;
let files: MemoryFileStore;
let queue: InMemoryScanQueue;
let runner: ScanRunner;
let scanId: string;
let clock: number;

const drain = () => queue.drain((job) => runner.runStep(job), 300);
const codeFindings = async () =>
  (await store.query(orgCollection(ORG, "codeFindings"))).map((d) => ({
    id: d.id,
    ...(d.data as CodeFinding),
  }));
const findingFor = async (kind: string, symbol: string | null, file?: string) =>
  (await codeFindings()).find(
    (f) => f.kind === kind && f.symbol === symbol && (!file || f.filePath === file),
  )!;
const writes = () => sim.world.writes.filter((w) => w.path.startsWith("/repos/ada-gh/shop"));
const mergeCalls = () => writes().filter((w) => w.method === "PUT" && w.path.endsWith("/merge"));
const expectCode = (p: Promise<unknown>, code: string, message?: RegExp) =>
  expect(p).rejects.toMatchObject({
    code,
    ...(message ? { message: expect.stringMatching(message) } : {}),
  });
const prDoc = async (id: string) => (await services.repos.pullRequests.get(ORG, id))!.data;
const audit = async () =>
  (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action as string);
const merge = (prId: string, extra: Record<string, unknown> = {}, actor = actors.maintainer) =>
  services.pullRequests.accept(actor, ORG, prId, {
    approve: true,
    confirmFlagKey: "main",
    acknowledgeNoChecks: true,
    ...extra,
  });

function buildProvider(fetchImpl: typeof fetch) {
  const auth = new GitHubAppAuth({
    appId: "1234",
    privateKey,
    apiUrl: "https://api.github.com",
    fetchImpl,
  });
  return new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth,
    fetchImpl,
    sleep: async () => undefined,
  });
}

/** Approves a cleanup of legacyFormat: commits it to a cleanup branch and opens the pull request. */
async function openCleanup(
  kind = "unused_declaration",
  symbol: string | null = "legacyFormat",
  file?: string,
) {
  const f = await findingFor(kind, symbol, file);
  const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, {
    codeFindingIds: [f.id],
  });
  const created = await services.codeCleanup.accept(actors.maintainer, ORG, {
    patchId,
    reviewedDiff: true,
  });
  return { findingId: f.id, patchId, prId: pullRequestIdForPatch(patchId), created };
}

beforeEach(async () => {
  sim = simulatedGitHub();
  sim.world.repos.get("ada-gh/shop")!.files = { ...FILES };
  provider = buildProvider(sim.fetchImpl);
  clock = Date.parse("2026-03-01T12:00:00Z");
  const seeded = setup(() => new Date((clock += 1000)));
  store = seeded.store;
  files = new MemoryFileStore();
  queue = new InMemoryScanQueue();
  services = createDomainServices(
    store,
    files,
    seeded.now,
    queue,
    githubSources,
    githubGateway(store),
    "https://flags.example.com",
  );
  const integrations = new IntegrationService(
    store,
    services.repos,
    services.repositories,
    () => provider,
  );
  runner = new ScanRunner(
    new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, null, files),
      logger: new MemoryLogger(),
      now: seeded.now,
    }),
    queue,
  );
  const user = await verifyInstallationAccess(
    {
      webUrl: "https://github.com",
      apiUrl: "https://api.github.com",
      clientId: "Iv1.app",
      clientSecret: "s",
      fetchImpl: sim.fetchImpl,
    },
    "code-ada",
    "111",
  );
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
  const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
    owner: "ada-gh",
    name: "shop",
  });
  scanId = (await services.scans.start(actors.maintainer, ORG, { repositoryId })).scanId;
  await drain();
  sim.world.writes.length = 0;
});

describe("approved cleanup → real cleanup branch and pull request", () => {
  it("commits only the approved change to scancodeflag/cleanup-<scan>-…, never to main, and records GitHub's line counts", async () => {
    const { prId, created } = await openCleanup();
    expect(created).toMatchObject({
      status: "open",
      externalUrl: "https://github.com/ada-gh/shop/pull/101",
    });
    const pr = await prDoc(prId);
    expect(pr.headBranch).toMatch(new RegExp(`^scancodeflag/cleanup-${scanId}-[a-z0-9]{1,8}$`));
    // The branch exists on GitHub, points at a real commit whose parent is the analysed commit.
    const head = sim.headOf(pr.headBranch)!;
    expect(head).toBe(pr.headCommitSha);
    expect(sim.world.commits.get(head)!.parents).toEqual([INITIAL_SHA]);
    expect(sim.filesOn("ada-gh/shop", pr.headBranch)["src/money.ts"]).not.toContain("legacyFormat");
    expect(sim.filesOn("ada-gh/shop", pr.headBranch)["src/orphan.ts"]).toBe(FILES["src/orphan.ts"]); // unapproved code untouched
    expect(sim.headOf("main")).toBe(INITIAL_SHA); // main unchanged
    expect(pr).toMatchObject({
      status: "open",
      scanId,
      baseCommitSha: INITIAL_SHA,
      linesAdded: 0,
      linesDeleted: 4,
      committedFiles: [{ path: "src/money.ts", status: "modified", additions: 0, deletions: 4 }],
    });
    expect(sim.world.pulls[0]!.body).toContain(`Scan: \`${scanId}\``);
    expect(sim.world.pulls[0]!.body).toContain("+0 / -4 line(s)");
  });

  it("refuses to create anything when the App can't write to the repository", async () => {
    sim.world.permissions.contents = "read";
    const { created } = await openCleanup();
    expect(created).toMatchObject({
      status: "failed",
      error: { code: "INSUFFICIENT_PERMISSIONS" },
    });
    expect(writes()).toEqual([]);
  });

  it("reuses the pull request GitHub already opened when a retry follows a lost response (no duplicate)", async () => {
    const { prId, patchId } = await openCleanup();
    // Simulate a crash after GitHub opened the PR but before it was recorded.
    await store.runTransaction(async (tx) =>
      tx.update(services.repos.pullRequests.ref(ORG, prId), {
        status: "failed",
        externalNumber: null,
        externalUrl: null,
        error: { code: "PROVIDER_ERROR", message: "lost" },
      }),
    );
    const retried = await services.codeCleanup.accept(actors.maintainer, ORG, {
      patchId,
      reviewedDiff: true,
    });
    expect(retried).toMatchObject({
      status: "open",
      externalUrl: "https://github.com/ada-gh/shop/pull/101",
    });
    expect(sim.world.pulls).toHaveLength(1);
    expect(writes().filter((w) => w.path.endsWith("/git/commits"))).toHaveLength(1); // one commit
  });
});

describe("CI check results on the pull request record", () => {
  it("stores at most 20 runs (failing first) while the totals count all of them", async () => {
    const { prId } = await openCleanup();
    sim.world.checkRuns = Array.from({ length: 25 }, (_, i) => ({ name: `job-${i}`, status: "completed", conclusion: i === 24 ? "failure" : "success", html_url: null }));
    await services.pullRequests.sync(actors.maintainer, ORG, prId);
    const checks = (await prDoc(prId)).checks!;
    expect(checks).toMatchObject({ state: "failure", total: 25, failed: 1, passed: 24 });
    expect(checks.runs).toHaveLength(20);
    expect(checks.runs[0]).toMatchObject({ name: "job-24", status: "failed" });
  });

  it("keeps the checks a merge was based on, pinned to the reviewed head", async () => {
    const { prId } = await openCleanup();
    sim.world.checkRuns = [{ name: "build", status: "completed", conclusion: "success", html_url: null }];
    await merge(prId);
    const pr = await prDoc(prId);
    expect(pr).toMatchObject({ status: "merged", checks: { state: "success", total: 1, sha: pr.headCommitSha } });
  });
});

describe("retries after a commit whose SHA was never saved", () => {
  const commitWrites = () => writes().filter((w) => w.method === "POST" && w.path.endsWith("/git/commits"));

  /** GitHub has the commit on the cleanup branch, but ScanCodeFlag lost its SHA (crash or lost response). */
  async function lostCommitSha() {
    sim.world.failPulls = 502;
    const opened = await openCleanup();
    expect(opened.created.status).toBe("failed");
    const committed = (await prDoc(opened.prId)).headCommitSha!;
    await store.runTransaction(async (tx) =>
      tx.update(services.repos.pullRequests.ref(ORG, opened.prId), { headCommitSha: null, linesAdded: null, linesDeleted: null }),
    );
    sim.world.failPulls = null;
    return { ...opened, committed };
  }
  const retry = (patchId: string) => services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });

  it("reuses the existing commit: no duplicate or empty commit, and it is audited", async () => {
    const { prId, patchId, committed } = await lostCommitSha();
    expect(commitWrites()).toHaveLength(1);

    expect(await retry(patchId)).toMatchObject({ status: "open" });
    expect(commitWrites()).toHaveLength(1); // still exactly one commit
    const pr = await prDoc(prId);
    expect(pr).toMatchObject({ status: "open", headCommitSha: committed, linesDeleted: 4 });
    expect(sim.headOf(pr.headBranch)).toBe(committed);
    expect(sim.world.commits.get(committed)!.parents).toEqual([INITIAL_SHA]);
    expect(sim.world.pulls).toHaveLength(1);
    expect(await audit()).toContain("pull_request.commit_reused");
  });

  it("refuses when someone pushed other changes to the cleanup branch, and commits nothing", async () => {
    const { prId, patchId } = await lostCommitSha();
    const branch = (await prDoc(prId)).headBranch;
    sim.pushCommit("ada-gh/shop", branch, { "src/extra.ts": "export {};\n" });
    const before = sim.headOf(branch);

    expect(await retry(patchId)).toMatchObject({ status: "failed", error: { code: "BRANCH_DIVERGED" } });
    expect(commitWrites()).toHaveLength(1);
    expect(sim.headOf(branch)).toBe(before);
    expect(sim.world.pulls).toHaveLength(0);
    expect(sim.headOf("main")).toBe(INITIAL_SHA);
  });

  it("refuses when the branch moved without the approved change", async () => {
    sim.world.failPulls = 502;
    const { prId, patchId } = await openCleanup();
    const branch = (await prDoc(prId)).headBranch;
    // Rewind: the branch holds an unrelated commit instead of ours.
    sim.world.heads.set(branch, INITIAL_SHA);
    sim.pushCommit("ada-gh/shop", branch, { "README.md": "hi\n" });
    await store.runTransaction(async (tx) =>
      tx.update(services.repos.pullRequests.ref(ORG, prId), { headCommitSha: null, linesAdded: null, linesDeleted: null }),
    );
    sim.world.failPulls = null;

    expect(await retry(patchId)).toMatchObject({ status: "failed", error: { code: "BRANCH_DIVERGED" } });
    expect(commitWrites()).toHaveLength(1);
  });
});

describe("Merge into main from ScanCodeFlag", () => {
  it("shows readiness from GitHub, requires explicit confirmation, merges, verifies, and updates the findings and the report", async () => {
    const { prId, findingId } = await openCleanup();
    const ready = await services.pullRequests.readiness(actors.viewer, ORG, prId);
    expect(ready).toMatchObject({
      remoteState: "open",
      ready: true,
      noChecks: true,
      requiresNoChecksAck: true,
      mergeableState: "clean",
      method: "squash",
      allowedMethods: ["merge", "squash"],
      deletions: 4,
    });
    expect(ready.files).toEqual([
      expect.objectContaining({ path: "src/money.ts", status: "modified", deletions: 4 }),
    ]);
    expect(ready.files[0]!.patch).toContain("-function legacyFormat(n: number) {");

    await expectCode(merge(prId, {}, actors.viewer), "permission-denied");
    await expectCode(merge(prId, { confirmFlagKey: "develop" }), "invalid-argument", /Type main/);
    await expectCode(
      merge(prId, { acknowledgeNoChecks: false }),
      "invalid-argument",
      /No CI checks ran/,
    );
    expect(mergeCalls()).toEqual([]);

    const result = await merge(prId);
    expect(result).toMatchObject({ status: "merged", merged: true, alreadyMerged: false });
    // GitHub merged exactly the reviewed commit with an allowed method; main now has the cleaned code.
    const pr = await prDoc(prId);
    expect(mergeCalls()).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ sha: pr.headCommitSha, merge_method: "squash" }),
      }),
    ]);
    expect(sim.headOf("main")).toBe(result.mergeCommitSha);
    expect(sim.filesOn("ada-gh/shop", "main")["src/money.ts"]).not.toContain("legacyFormat");
    expect(sim.filesOn("ada-gh/shop", "main")["src/index.ts"]).toBe(FILES["src/index.ts"]);
    expect(pr).toMatchObject({
      status: "merged",
      mergeCommitSha: result.mergeCommitSha,
      mergedBy: actors.maintainer.uid,
      mergeMethod: "squash",
      decision: "accepted",
      mergeStartedAt: null,
      mergeError: null,
    });
    expect(pr.mergedAt).toBeInstanceOf(Date);
    expect((await services.repos.codeFindings.get(ORG, findingId))!.data).toMatchObject({
      status: "resolved",
      resolution: "merged",
    });
    expect(await audit()).toEqual(
      expect.arrayContaining([
        "pull_request.accepted",
        "pull_request.merged",
        "code_finding.resolved",
      ]),
    );

    const csv = (await services.reports.scanCsv(actors.viewer, ORG, scanId)).csv;
    expect(parseCsv(csv).find((r) => r.symbolName === "legacyFormat")).toMatchObject({ filePath: "src/money.ts", lineNumber: "8", symbolType: "function", isUsed: "false", usageStatus: "confirmed_unused", reviewStatus: "resolved", removalStatus: "removed_merged" });

    // Retrying is safe: no second merge request.
    await expect(merge(prId)).resolves.toMatchObject({ alreadyMerged: true });
    expect(mergeCalls()).toHaveLength(1);
  });

  it("blocks on failing or running CI checks, and on required checks that didn't pass", async () => {
    const { prId } = await openCleanup();
    sim.world.checkRuns = [
      { name: "test", status: "completed", conclusion: "failure", html_url: null },
    ];
    await expectCode(merge(prId), "conflict", /CI check\(s\) failed/);
    expect((await prDoc(prId)).mergeReadiness).toMatchObject({
      ready: false,
      blockers: expect.arrayContaining([expect.objectContaining({ code: "CHECKS_FAILING" })]),
    });

    sim.world.checkRuns = [
      { name: "test", status: "in_progress", conclusion: null, html_url: null },
    ];
    await expectCode(merge(prId), "unavailable", /still running/);

    sim.world.checkRuns = [
      { name: "lint", status: "completed", conclusion: "success", html_url: null },
    ];
    await services.settings.update(actors.admin, ORG, "cleanup", { requiredCheckNames: ["test"] });
    await expectCode(merge(prId), "conflict", /required check "test" hasn't reported/);
    expect(mergeCalls()).toEqual([]);

    sim.world.checkRuns.push({
      name: "test",
      status: "completed",
      conclusion: "success",
      html_url: null,
    });
    // Checks ran, so no acknowledgement is needed.
    await expect(merge(prId, { acknowledgeNoChecks: false })).resolves.toMatchObject({
      merged: true,
    });
  });

  it("can require CI checks: no checks means no merge", async () => {
    const { prId } = await openCleanup();
    await services.settings.update(actors.admin, ORG, "cleanup", {
      allowMergeWithoutChecks: false,
    });
    await expectCode(merge(prId), "conflict", /No CI checks ran/);
    expect(mergeCalls()).toEqual([]);
  });

  it("never bypasses branch protection: reports GitHub's refusal and keeps the pull request open", async () => {
    const { prId } = await openCleanup();
    sim.world.requireApprovingReview = true; // GitHub reports mergeable_state "blocked"
    await expectCode(merge(prId), "conflict", /branch protection blocks the merge/);
    expect(mergeCalls()).toEqual([]);

    // GitHub says clean but still refuses at merge time: its reason is shown, nothing is recorded as merged.
    sim.world.mergeability.set(101, { mergeable: true, state: "clean" });
    await expectCode(merge(prId), "conflict", /approving review is required/);
    const pr = await prDoc(prId);
    expect(pr).toMatchObject({
      status: "open",
      mergeCommitSha: null,
      mergeStartedAt: null,
      mergeError: { message: expect.stringMatching(/approving review/) },
    });
    expect(sim.headOf("main")).toBe(INITIAL_SHA);
  });

  it("refuses merge conflicts, stale target branches and commits pushed after review", async () => {
    const { prId } = await openCleanup();
    sim.world.mergeability.set(101, { mergeable: false, state: "dirty" });
    await expectCode(merge(prId), "conflict", /merge conflicts/);
    sim.world.mergeability.delete(101);

    sim.pushCommit("ada-gh/shop", "main", { "src/new.ts": 'import { legacy } from "./money";\n' });
    await expectCode(merge(prId), "conflict", /main has new commits since the analysis/);
    const moved = sim.headOf("main");

    const pr = await prDoc(prId);
    sim.world.heads.set("main", INITIAL_SHA);
    sim.pushCommit("ada-gh/shop", pr.headBranch, { "src/extra.ts": "export {};\n" });
    await expectCode(merge(prId), "conflict", /New commits were pushed/);
    expect(mergeCalls()).toEqual([]);
    expect(moved).not.toBe(INITIAL_SHA);
  });

  it("uses only merge methods the repository allows", async () => {
    const { prId } = await openCleanup();
    sim.world.mergeMethods = { merge: false, squash: false, rebase: true };
    expect(await services.pullRequests.readiness(actors.maintainer, ORG, prId)).toMatchObject({
      method: "rebase",
      allowedMethods: ["rebase"],
    });
    await merge(prId, { mergeMethod: "squash" });
    expect(mergeCalls()[0]!.body).toMatchObject({ merge_method: "rebase" });
  });

  it("refuses when no merge method is allowed, or the App lacks write permission", async () => {
    const { prId } = await openCleanup();
    sim.world.mergeMethods = { merge: false, squash: false, rebase: false };
    await expectCode(merge(prId), "conflict", /doesn't allow any merge method/);
    sim.world.mergeMethods = { merge: true, squash: true, rebase: false };
    sim.world.permissions.contents = "read";
    await expectCode(merge(prId), "conflict", /Contents: Read and write/);
    expect(mergeCalls()).toEqual([]);
  });

  it("reports GitHub API failures without a false success, and a retry works", async () => {
    const { prId } = await openCleanup();
    sim.world.failMerge = 502;
    await expectCode(merge(prId), "unavailable");
    expect(await prDoc(prId)).toMatchObject({
      status: "open",
      mergeStartedAt: null,
      mergeError: { code: "MERGE_UNAVAILABLE" },
    });
    sim.world.failMerge = null;
    await expect(merge(prId)).resolves.toMatchObject({ merged: true });
  });

  it("doesn't record a merge GitHub doesn't confirm", async () => {
    const { prId } = await openCleanup();
    // GitHub answers the merge request, but reading the pull request back still shows it open.
    provider = buildProvider((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await sim.fetchImpl(input, init);
      const path = new URL(String(input)).pathname;
      if (/\/pulls\/101$/.test(path) && (init?.method ?? "GET") === "GET" && mergeCalls().length) {
        const body = (await res.json()) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ...body, state: "open", merged: false, merged_at: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return res;
    }) as typeof fetch);
    await expectCode(merge(prId), "unavailable", /doesn't report the pull request as merged yet/);
    expect(await prDoc(prId)).toMatchObject({
      status: "open",
      mergeCommitSha: null,
      mergeError: { code: "MERGE_UNCONFIRMED" },
    });
  });

  it("blocks a second merge while one is in flight", async () => {
    const { prId } = await openCleanup();
    await store.runTransaction(async (tx) =>
      tx.update(services.repos.pullRequests.ref(ORG, prId), { mergeStartedAt: new Date(clock) }),
    );
    await expectCode(merge(prId), "conflict", /already in progress/);
    expect(mergeCalls()).toEqual([]);
  });

  it("isolates organizations", async () => {
    const { prId } = await openCleanup();
    await expect(
      services.pullRequests.accept(actors.outsider, ORG, prId, {
        approve: true,
        confirmFlagKey: "main",
      }),
    ).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.pullRequests.readiness(actors.outsider, ORG, prId)).rejects.toMatchObject(
      { code: "permission-denied" },
    );
    await expect(
      services.pullRequests.accept(actors.outsider, OTHER_ORG, prId, {
        approve: true,
        confirmFlagKey: "main",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(mergeCalls()).toEqual([]);
  });
});

describe("reject", () => {
  it("before commit leaves GitHub unchanged; after the PR opened it closes the PR and never touches main", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, {
      codeFindingIds: [legacy.id],
    });
    await services.codeCleanup.reject(actors.maintainer, ORG, { patchId, reason: "Keep for now" });
    expect(writes()).toEqual([]);

    const orphan = await openCleanup("unused_file", null, "src/orphan.ts");
    sim.world.writes.length = 0;
    await services.codeCleanup.reject(actors.maintainer, ORG, {
      patchId: orphan.patchId,
      reason: "Loaded by a plugin",
    });
    expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      "PATCH /repos/ada-gh/shop/pulls/101",
    ]);
    expect(sim.headOf("main")).toBe(INITIAL_SHA);
    await expectCode(merge(orphan.prId), "conflict", /declined/);
  });
});
