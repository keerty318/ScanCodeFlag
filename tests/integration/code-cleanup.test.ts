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
 * Unused-code cleanup end to end against the production GitHub provider,
 * scan pipeline, CodeCleanupService and PullRequestService. Only GitHub's
 * HTTP API is simulated (every write request is recorded), and Firestore and
 * Storage are in memory.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;

vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));
const { githubSources } = await import("@/lib/scans");
const { githubGateway } = await import("@/lib/integrations/git-gateway");

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true }),
  "src/index.ts": 'import { formatPrice } from "./money";\nconsole.log(formatPrice(5));\n',
  "src/money.ts": [
    'import { round, floor } from "./math";',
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
    "const started = Date.now();",
    "",
  ].join("\n"),
  "src/math.ts": "export const round = (n: number) => Math.round(n);\nexport const floor = (n: number) => Math.floor(n);\n",
  "src/orphan.ts": "export function orphan() {\n  return 1;\n}\n",
  // Build output and dependencies are never read, and never count against the evidence.
  "dist/bundle.js": "export const bundled = 1;\n",
  "node_modules/left-pad/index.js": "module.exports = (s) => s;\n",
};

let services: ReturnType<typeof createDomainServices>;
let files: MemoryFileStore;
let integrations: IntegrationService;
let queue: InMemoryScanQueue;
let runner: ScanRunner;
let repositoryId: string;
let scanId: string;

const drain = () => queue.drain((job) => runner.runStep(job), 300);
const codeFindings = async (org = ORG) => (await store.query(orgCollection(org, "codeFindings"))).map((d) => ({ id: d.id, ...(d.data as CodeFinding) }));
const findingFor = async (kind: string, symbol: string | null, file?: string) =>
  (await codeFindings()).find((f) => f.kind === kind && f.symbol === symbol && (!file || f.filePath === file))!;
const repoWrites = () => sim.world.writes.filter((w) => w.path.startsWith("/repos/ada-gh/shop"));
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

beforeEach(async () => {
  sim = simulatedGitHub();
  sim.world.repos.get("ada-gh/shop")!.files = { ...FILES };
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  const seeded = setup();
  store = seeded.store;
  files = new MemoryFileStore();
  queue = new InMemoryScanQueue();
  services = createDomainServices(store, files, seeded.now, queue, githubSources, githubGateway(store), "https://flags.example.com");
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  runner = new ScanRunner(
    new ScanWorker({ store, repos: services.repos, flags: services.flags, findings: services.findings, ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now), logger: new MemoryLogger(), now: seeded.now }),
    queue,
  );
  const user = await verifyInstallationAccess({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "s", fetchImpl: sim.fetchImpl }, "code-ada", "111");
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
  repositoryId = (await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" })).repositoryId;
  scanId = (await services.scans.start(actors.maintainer, ORG, { repositoryId })).scanId;
  await drain();
  sim.world.writes.length = 0;
});

describe("findings come from the real scanner output", () => {
  it("records unused code with evidence, at the scanned commit, scoped to the organization", async () => {
    const scan = (await services.repos.scans.get(ORG, scanId))!.data;
    expect(scan).toMatchObject({ status: "completed", commitSha: INITIAL_SHA });
    expect(scan.codeAnalysis).toMatchObject({ modules: 4, analysed: 4 });
    const all = await codeFindings();
    expect(all.map((f) => `${f.kind}:${f.symbol ?? f.filePath}`).sort()).toEqual([
      "unused_declaration:legacyFormat",
      "unused_declaration:started",
      "unused_export:floor",
      "unused_export:orphan",
      "unused_file:src/orphan.ts",
      "unused_import:floor",
    ].sort());
    // floor is only imported by an import that is itself unused: reported, but review-only until that import goes.
    expect(await findingFor("unused_export", "floor")).toMatchObject({ actionable: false, reasons: [expect.objectContaining({ code: "IMPORTED_BUT_UNUSED" })] });
    expect(all.every((f) => f.scanId === scanId && f.commitSha === INITIAL_SHA && f.repositoryId === repositoryId)).toBe(true);
    expect(await findingFor("unused_declaration", "started")).toMatchObject({ actionable: false, proposedAction: "review_only" });
    expect(await codeFindings(OTHER_ORG)).toEqual([]);
    // Scanning never wrote to GitHub.
    expect(repoWrites()).toEqual([]);
  });
});

describe("proposal preview", () => {
  it("builds the cleaned file from the scanned commit and deletes exactly the target lines, without touching GitHub", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId, status } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    expect(status).toBe("ready");
    const patch = (await services.repos.patches.get(ORG, patchId))!.data;
    expect(patch).toMatchObject({ kind: "code", codeFindingIds: [legacy.id], baseCommitSha: INITIAL_SHA, flagKey: null });
    expect(patch.deletions).toEqual([{ findingId: legacy.id, path: "src/money.ts", startLine: 8, endLine: 10, description: 'Delete the unused declaration "legacyFormat" (lines 8–10).' }]);
    expect(patch.diff).toContain("-/** Old helper, no longer used. */");
    expect(patch.diff).toContain("-function legacyFormat(n: number) {");
    expect(patch.diff).not.toMatch(/^-.*formatPrice/m);
    expect(patch.validation.checks.every((c) => c.passed)).toBe(true);
    expect(patch.validation.skipped.map((s) => s.code)).toEqual(["TESTS_NOT_RUN", "TYPECHECK_NOT_RUN"]);
    // No file is stored anywhere: only the change set's fingerprint, rebuilt from the commit on acceptance.
    expect(patch.artifact).toMatchObject({ path: "", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(files.objects.size).toBe(0);
    const rebuilt = await services.patches.loadArtifact(ORG, patchId, patch);
    expect(rebuilt.files).toEqual([expect.objectContaining({ path: "src/money.ts", updated: expect.not.stringContaining("legacyFormat") })]);
    expect(repoWrites()).toEqual([]); // the repository is untouched
    expect(sim.world.repos.get("ada-gh/shop")!.files["src/money.ts"]).toBe(FILES["src/money.ts"]);
  });

  it("refuses review-only findings, viewers and other organizations", async () => {
    const started = await findingFor("unused_declaration", "started");
    await expectCode(services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [started.id] }), "invalid-argument");
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    await expectCode(services.codeCleanup.propose(actors.viewer, ORG, { codeFindingIds: [legacy.id] }), "permission-denied");
    await expectCode(services.codeCleanup.propose(actors.outsider, ORG, { codeFindingIds: [legacy.id] }), "permission-denied");
    await expectCode(services.codeCleanup.propose(actors.outsider, OTHER_ORG, { codeFindingIds: [legacy.id] }), "not-found");
  });

  it("proposes a whole-file deletion only for strongly unused files", async () => {
    const orphan = await findingFor("unused_file", null, "src/orphan.ts");
    expect(orphan).toMatchObject({ actionable: true, evidence: "strong", proposedAction: "delete_file" });
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [orphan.id] });
    const patch = (await services.repos.patches.get(ORG, patchId))!.data;
    expect(patch.files).toMatchObject([{ path: "src/orphan.ts", status: "deleted" }]);
    expect(patch.diff).toContain("deleted file mode 100644");
    expect(patch.validation.checks).toContainEqual(expect.objectContaining({ code: "NO_IMPORTERS", passed: true }));
  });
});

describe("accept", () => {
  it("creates a branch from the verified commit, one commit with only the accepted deletions, and a pull request", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const unusedImport = await findingFor("unused_import", "floor");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id, unusedImport.id] });
    await expectCode(services.codeCleanup.accept(actors.viewer, ORG, { patchId, reviewedDiff: true }), "permission-denied");
    await expectCode(services.codeCleanup.accept(actors.maintainer, ORG, { patchId }), "invalid-argument"); // must confirm the review

    const result = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    expect(result).toMatchObject({ status: "open", created: true, externalUrl: "https://github.com/ada-gh/shop/pull/101" });

    const writes = repoWrites();
    const branchRef = writes.find((w) => w.path.endsWith("/git/refs"))!;
    expect(branchRef.body).toMatchObject({ sha: INITIAL_SHA });
    const headBranch = String((branchRef.body as { ref: string }).ref).replace("refs/heads/", "");
    expect(headBranch).toMatch(new RegExp(`^scancodeflag/cleanup-${scanId}-`));
    // Never a write to the base branch.
    expect(writes.some((w) => w.path.endsWith("/git/refs/heads/main"))).toBe(false);
    expect(sim.world.heads.get("main")).toBeUndefined();

    const tree = writes.find((w) => w.path.endsWith("/git/trees"))!.body as { tree: { path: string; content: string }[] };
    expect(tree.tree.map((t) => t.path)).toEqual(["src/money.ts"]);
    const cleaned = tree.tree[0]!.content;
    expect(cleaned).not.toContain("legacyFormat");
    expect(cleaned).toContain('import { round } from "./math";');
    expect(cleaned).toContain("export function formatPrice");
    expect(cleaned).toContain("const started = Date.now();"); // review-only code is kept

    const pr = (await services.repos.pullRequests.get(ORG, pullRequestIdForPatch(patchId)))!.data;
    expect(pr).toMatchObject({ kind: "code", status: "open", externalNumber: 101, codeFindingIds: [legacy.id, unusedImport.id], baseCommitSha: INITIAL_SHA, flagKey: null });
    expect(pr.description).toContain("## Deletions");
    expect(pr.description).toContain("https://flags.example.com/cleanup/");
    expect(pr.description).toContain(`Scan: \`${scanId}\` ([scan report](https://flags.example.com/scans/${scanId}))`);
    // Line counts come from GitHub's diff of the committed change, and are in the PR description.
    expect(pr).toMatchObject({ scanId, linesAdded: 1, linesDeleted: 6, committedFiles: [{ path: "src/money.ts", status: "modified", additions: 1, deletions: 6 }] });
    expect(pr.description).toContain("## Committed changes");
    expect(pr.description).toContain("1 file(s), +1 / -6 line(s)");
    expect(sim.world.pulls[0]!.body).toContain("## Committed changes");
    expect(sim.world.pulls[0]).toMatchObject({ head: headBranch, base: "main" });
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data.status).toBe("accepted");
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);
    expect(audit).toEqual(expect.arrayContaining(["cleanup.proposed", "cleanup.accepted", "pull_request.approved", "pull_request.opened"]));
  });

  it("deletes a whole file in the pull request commit", async () => {
    const orphan = await findingFor("unused_file", null, "src/orphan.ts");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [orphan.id] });
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    const tree = repoWrites().find((w) => w.path.endsWith("/git/trees"))!.body as { tree: { path: string; sha?: null }[] };
    expect(tree.tree).toEqual([expect.objectContaining({ path: "src/orphan.ts", sha: null })]);
  });

  it("marks the proposal stale, and changes nothing, when the branch moved after the analysis", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    sim.world.heads.set("main", "f".repeat(40)); // someone pushed to main
    const result = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    expect(result).toMatchObject({ stale: true, status: "failed", error: { code: "BASE_CHANGED" } });
    expect((await services.repos.patches.get(ORG, patchId))!.data.status).toBe("stale");
    expect(repoWrites()).toEqual([]);
    expect(await services.repos.pullRequests.get(ORG, pullRequestIdForPatch(patchId))).toBeNull();
    await expectCode(services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true }), "conflict");
  });

  it("reports a failed pull request honestly (no success), keeps the base branch untouched, and can retry", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    sim.world.failPulls = 422;
    const failed = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    expect(failed).toMatchObject({ status: "failed", created: false, externalUrl: null });
    const pr = (await services.repos.pullRequests.get(ORG, pullRequestIdForPatch(patchId)))!.data;
    expect(pr).toMatchObject({ status: "failed", externalNumber: null, externalUrl: null });
    expect(sim.world.pulls).toEqual([]);
    expect(sim.world.heads.get("main")).toBeUndefined();

    sim.world.failPulls = null;
    const retried = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    expect(retried).toMatchObject({ status: "open" });
    expect(sim.world.pulls).toHaveLength(1);
  });
});

describe("merge on GitHub", () => {
  it("records the merge, CI results and resolves the findings only once GitHub confirms it", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    const prId = pullRequestIdForPatch(patchId);
    // Merging from ScanCodeFlag needs the target branch typed as confirmation.
    await expectCode(services.pullRequests.accept(actors.maintainer, ORG, prId, { approve: true, confirmFlagKey: "x" }), "invalid-argument");

    sim.world.checkRuns = [{ name: "test", status: "completed", conclusion: "success", html_url: "https://github.com/ada-gh/shop/runs/1" }];
    await services.pullRequests.sync(actors.maintainer, ORG, prId);
    let pr = (await services.repos.pullRequests.get(ORG, prId))!.data;
    expect(pr.status).toBe("open");
    expect(pr.checks).toMatchObject({ state: "success", passed: 1, failed: 0 });
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data.status).toBe("accepted");

    sim.mergeOnGitHub(101);
    await services.pullRequests.sync(null, ORG, prId);
    pr = (await services.repos.pullRequests.get(ORG, prId))!.data;
    expect(pr).toMatchObject({ status: "merged", mergeCommitSha: "e".repeat(40) });
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data).toMatchObject({ status: "resolved", resolution: "merged" });
  });
});

describe("reject", () => {
  it("leaves GitHub unchanged, discards the proposal and survives rescans", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await expectCode(services.codeCleanup.reject(actors.viewer, ORG, { patchId }), "permission-denied");

    await services.codeCleanup.reject(actors.maintainer, ORG, { patchId, reason: "Loaded by the plugin system" });
    expect(repoWrites()).toEqual([]);
    const patch = (await services.repos.patches.get(ORG, patchId))!.data;
    expect(patch).toMatchObject({ status: "rejected", rejectionReason: "Loaded by the plugin system", diff: "", artifact: null });
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data).toMatchObject({ status: "rejected", rejectionReason: "Loaded by the plugin system" });
    await expectCode(services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true }), "conflict");
    expect(sim.world.repos.get("ada-gh/shop")!.files["src/money.ts"]).toBe(FILES["src/money.ts"]);

    // A fresh scan keeps the person's decision; reopening allows a new proposal later.
    await services.scans.start(actors.maintainer, ORG, { repositoryId, idempotencyKey: "rescan-1" });
    await drain();
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data.status).toBe("rejected");
    await services.codeCleanup.reopen(actors.maintainer, ORG, legacy.id);
    const fresh = (await services.repos.codeFindings.get(ORG, legacy.id))!.data;
    expect(fresh.status).toBe("open");
    await expect(services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] })).resolves.toMatchObject({ status: "ready" });
  });

  it("closes the unmerged pull request of an accepted proposal, and never touches the base branch", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    sim.world.writes.length = 0;

    const result = await services.codeCleanup.reject(actors.maintainer, ORG, { patchId, reason: "Not now" });
    expect(result).toEqual({ closedPullRequest: true });
    expect(repoWrites().map((w) => `${w.method} ${w.path}`)).toEqual(["PATCH /repos/ada-gh/shop/pulls/101"]);
    expect(sim.world.pulls[0]).toMatchObject({ state: "closed", merged: false });
    const pr = (await services.repos.pullRequests.get(ORG, pullRequestIdForPatch(patchId)))!.data;
    expect(pr).toMatchObject({ status: "closed", decision: "declined" });
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data.status).toBe("rejected");
  });

  it("refuses to reject an already merged cleanup (a merge is never silently reverted)", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    sim.mergeOnGitHub(101);
    await services.pullRequests.sync(null, ORG, pullRequestIdForPatch(patchId));
    await expectCode(services.codeCleanup.reject(actors.maintainer, ORG, { patchId }), "conflict");
  });
});

describe("CSV report", () => {
  it("lists the scan's actual findings for members of the organization only", async () => {
    const report = await services.reports.scanCsv(actors.viewer, ORG, scanId);
    const lines = report.csv.replace("﻿", "").trim().split("\r\n");
    expect(lines[0]).toBe(
      "scanId,repositoryName,branch,filePath,lineNumber,symbolName,symbolType,isUsed,usageStatus,referenceCount,referencedBy,confidence,deletionRisk,evidence,aiSummary,recommendedAction,reviewStatus,removalStatus",
    );
    expect(lines).toHaveLength(1 + report.rows);
    const rows = parseCsv(report.csv);
    expect(rows.find((r) => r.symbolName === "legacyFormat")).toMatchObject({ scanId, repositoryName: "ada-gh/shop", branch: "main", filePath: "src/money.ts", lineNumber: "8", symbolType: "function", isUsed: "false", usageStatus: "confirmed_unused", reviewStatus: "open" });
    expect(rows[0]!.evidence).toContain(`on commit ${INITIAL_SHA}`);
    expect(report.csv).toContain("AI summary unavailable");
    expect(report.fileName).toMatch(/^scancodeflag-ada-gh-shop-/);
    await expectCode(services.reports.scanCsv(actors.outsider, ORG, scanId), "permission-denied");
    await expectCode(services.reports.scanCsv(actors.outsider, OTHER_ORG, scanId), "not-found");
  });
});

describe("deciding on individual changes (simulated GitHub)", () => {
  it("leaves one change out, keeps its code, and re-proposes only the others without touching GitHub", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const unusedImport = await findingFor("unused_import", "floor");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id, unusedImport.id] });
    await expectCode(services.codeCleanup.leaveOut(actors.viewer, ORG, { patchId, codeFindingId: legacy.id }), "permission-denied");
    await expectCode(services.codeCleanup.leaveOut(actors.maintainer, ORG, { patchId, codeFindingId: "code-not-in-it" }), "invalid-argument");

    const next = await services.codeCleanup.leaveOut(actors.maintainer, ORG, { patchId, codeFindingId: legacy.id, reason: "Called from a template" });
    expect(next.status).toBe("ready");
    expect(next.patchId).not.toBe(patchId);
    expect(repoWrites()).toEqual([]);
    expect((await services.repos.patches.get(ORG, patchId))!.data.status).toBe("superseded");
    expect((await services.repos.codeFindings.get(ORG, legacy.id))!.data).toMatchObject({ status: "rejected", rejectionReason: "Called from a template" });

    const proposal = (await services.repos.patches.get(ORG, next.patchId))!.data;
    expect(proposal.codeFindingIds).toEqual([unusedImport.id]);
    // The new diff removes only the unused import; the left-out function stays.
    expect(proposal.diff).toContain('-import { round, floor } from "./math";');
    expect(proposal.diff).not.toMatch(/^-.*legacyFormat/m);
    // A single-change proposal is rejected as a whole instead.
    await expectCode(services.codeCleanup.leaveOut(actors.maintainer, ORG, { patchId: next.patchId, codeFindingId: unusedImport.id }), "invalid-argument");

    // Accepting what remains commits only that change to a new branch.
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId: next.patchId, reviewedDiff: true });
    const tree = repoWrites().find((w) => w.path.endsWith("/git/trees"))!.body as { tree: { path: string; content: string }[] };
    expect(tree.tree[0]!.content).toContain("function legacyFormat");
    expect(tree.tree[0]!.content).toContain('import { round } from "./math";');
    expect(sim.world.heads.get("main")).toBeUndefined();
  });

  it("refuses to change an accepted proposal", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const unusedImport = await findingFor("unused_import", "floor");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id, unusedImport.id] });
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    await expectCode(services.codeCleanup.leaveOut(actors.maintainer, ORG, { patchId, codeFindingId: legacy.id }), "conflict");
  });

  it("never commits to the base branch, even from a tampered pull request record", async () => {
    const legacy = await findingFor("unused_declaration", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    // The first attempt fails at the pull request step; then the record is corrupted to point the head at main.
    sim.world.failPulls = 422;
    await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    sim.world.failPulls = null;
    const ref = services.repos.pullRequests.ref(ORG, pullRequestIdForPatch(patchId));
    const tamper = store.batch();
    tamper.update(ref, { headBranch: "main" });
    await tamper.commit();
    const writesBefore = repoWrites().length;

    const retry = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });
    expect(retry).toMatchObject({ status: "failed", error: { code: "UNSAFE_HEAD_BRANCH" } });
    expect(repoWrites()).toHaveLength(writesBefore);
    expect(sim.world.heads.get("main")).toBeUndefined();
  });
});
