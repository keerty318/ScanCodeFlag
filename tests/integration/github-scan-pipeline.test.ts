// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection, orgDoc } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";
import { USAGE_COLUMNS } from "@/domain/usage/usage-row";

/**
 * Real-repository scanning end to end, with no demo data anywhere:
 * GitHub App installation → repository import → scan of a selected branch →
 * files fetched from GitHub at a pinned commit → detection → persisted scan,
 * flags and findings. The production GitHub provider, App auth, scan source,
 * pipeline stages and services run unchanged; only GitHub's HTTP API is
 * simulated (tests/support/simulated-github.ts) and Firestore is in memory.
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

const SHA = "c".repeat(40);
const PAY_TS = 'export const pay = () => (isFeatureEnabled("new_checkout") ? "v2" : "v1");\n';
const INDEX_HTML = [
  "<!doctype html>",
  "<html><body>",
  '<script src="/vendor.js"></script>',
  "<script>",
  '  if (remoteConfig.getBoolean("dark_mode")) document.body.classList.add("dark");',
  "</script>",
  "</body></html>",
].join("\n");

let services: ReturnType<typeof createDomainServices>;
let integrations: IntegrationService;
let queue: InMemoryScanQueue;
let runner: ScanRunner;
let files: MemoryFileStore;

beforeEach(async () => {
  sim = simulatedGitHub();
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });

  const seeded = setup();
  store = seeded.store;
  queue = new InMemoryScanQueue();
  files = new MemoryFileStore();
  services = createDomainServices(store, files, seeded.now, queue, githubSources);
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  const worker = new ScanWorker({
    store,
    repos: services.repos,
    flags: services.flags,
    findings: services.findings,
    ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now),
    logger: new MemoryLogger(),
    now: seeded.now,
  });
  runner = new ScanRunner(worker, queue);

  // Ada links her installation (verified with GitHub) to ORG.
  const githubUser = await verifyInstallationAccess(
    { webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "secret", fetchImpl: sim.fetchImpl },
    "code-ada",
    "111",
  );
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", githubUser);
});

const drain = () => queue.drain((job) => runner.runStep(job), 200);

async function importRepo(name: "shop" | "blog", files: Record<string, string>) {
  sim.world.repos.get(`ada-gh/${name}`)!.files = files;
  return (await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name })).repositoryId;
}

async function scan(repositoryId: string, branch?: string) {
  const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId, ...(branch ? { branch } : {}) });
  await drain();
  return { scanId, scan: (await services.repos.scans.get(ORG, scanId))!.data };
}

const findingsOf = async (org: string) => (await store.query(orgCollection(org, "findings"))).map((f) => f.data as { flagKey: string; repositoryId: string; scanId: string });

const flagsOf = async (org: string) => (await store.query(orgCollection(org, "flags"))).map((f) => f.data as { key: string; repositoryIds: string[] });

describe("scanning a real (simulated-GitHub) repository", () => {
  it("scans the selected branch at a pinned commit and persists the flags it actually found", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS, "web/index.html": INDEX_HTML, "README.md": "# Shop\nisFeatureEnabled('in_docs')\n" });
    await integrations.setTrackedBranches(actors.admin, ORG, repositoryId, { branches: ["develop"] });

    const { scanId, scan: result } = await scan(repositoryId, "develop");
    expect(result).toMatchObject({ status: "completed", branch: "develop", commitSha: SHA, totalFiles: 2, filesScanned: 2, flagsDetected: 2 });
    expect(result.warnings.map((w) => w.code)).not.toContain("NO_SCANNABLE_FILES");

    // Files were listed and read at the pinned commit, never by branch name, and nothing was written.
    const repoCalls = sim.world.calls.filter((c) => c.path.startsWith("/repos/ada-gh/shop"));
    expect(repoCalls.some((c) => c.path === `/repos/ada-gh/shop/git/trees/${SHA}`)).toBe(true);
    expect(repoCalls.some((c) => c.path.startsWith("/repos/ada-gh/shop/git/trees/develop"))).toBe(false);
    expect(repoCalls.every((c) => c.method === "GET")).toBe(true);

    expect((await flagsOf(ORG)).map((f) => f.key).sort()).toEqual(["dark_mode", "new_checkout"]);
    // No usage data yet: both flags need manual review ("unknown"), so no finding is invented.
    expect(result.summary?.byClassification.unknown).toBe(2);
    expect(result.warnings.map((w) => w.code)).toContain("NO_USAGE_DATA");
    expect(result.findingsGenerated).toBe(0);
    expect(await findingsOf(ORG)).toEqual([]);
    expect(scanId).toBeTruthy();

    // Another organization sees none of it.
    expect(await findingsOf(OTHER_ORG)).toEqual([]);
    expect(await flagsOf(OTHER_ORG)).toEqual([]);
  });

  it("turns real usage evidence into a persisted finding that points at the scanned code", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS });
    // Two months of production evaluations, always enabled.
    const rows = Array.from({ length: 60 }, (_, i) => {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString();
      return `,ada-gh/shop,new_checkout,${day},production,user-${i % 7},true,25,sdk,`;
    });
    const csv = [USAGE_COLUMNS.join(","), ...rows].join("\n");
    await services.usageImports.importFile(actors.maintainer, ORG, { fileName: "usage.csv", contentType: "text/csv", bytes: new TextEncoder().encode(csv) });

    const { scanId, scan: result } = await scan(repositoryId);
    expect(result.status).toBe("completed");
    const findings = await store.query(orgCollection(ORG, "findings"));
    expect(result.findingsGenerated).toBe(findings.length);
    expect(findings.length).toBe(1);
    const finding = findings[0]!.data as unknown as { flagKey: string; repositoryId: string; scanId: string; evidence: { filePath: string; line: number }[]; usageSummary: { totalEvaluations: number } };
    expect(finding).toMatchObject({ flagKey: "new_checkout", repositoryId, scanId });
    expect(finding.evidence).toContainEqual(expect.objectContaining({ filePath: "src/pay.ts", line: 1 }));
    expect(await findingsOf(OTHER_ORG)).toEqual([]);
  });

  it("completes with zero results and says what the branch contained when no file can be scanned", async () => {
    const repositoryId = await importRepo("blog", { "README.md": "# Blog", "docs/guide.md": "...", "style.scss": "body{}" });
    const { scan: result } = await scan(repositoryId);
    expect(result).toMatchObject({ status: "completed", commitSha: SHA, totalFiles: 0, filesScanned: 0, flagsDetected: 0, findingsGenerated: 0 });
    const warning = result.warnings.find((w) => w.code === "NO_SCANNABLE_FILES")!;
    expect(warning.message).toContain("None of the 3 file(s)");
    expect(warning.message).toContain(".md (2)");
    expect(await findingsOf(ORG)).toEqual([]);
  });

  it("scans an HTML-only repository's inline scripts and honestly reports zero flags", async () => {
    const page = '<html><body><button onclick="toggleTheme()">Theme</button><script>function toggleTheme() { document.body.classList.toggle("dark"); }</script></body></html>';
    const repositoryId = await importRepo("blog", { "index.html": page });
    const { scan: result } = await scan(repositoryId);
    expect(result).toMatchObject({ status: "completed", totalFiles: 1, filesScanned: 1, flagsDetected: 0, findingsGenerated: 0 });
    expect(result.warnings.map((w) => w.code)).not.toContain("NO_SCANNABLE_FILES");
    expect(await findingsOf(ORG)).toEqual([]);
  });

  it("fails the scan with a clear error, and invents nothing, when GitHub access to the repository is revoked", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS });
    sim.world.installations.get(111)!.repos = ["ada-gh/blog"]; // removed from the installation on GitHub
    const { scan: result } = await scan(repositoryId);
    expect(result.status).toBe("failed");
    expect(result.errors.at(-1)?.code).toMatch(/REPOSITORY_(UNAVAILABLE|ACCESS_DENIED)/);
    expect(result).toMatchObject({ flagsDetected: 0, findingsGenerated: 0 });
    expect(await findingsOf(ORG)).toEqual([]);
  });

  it("can't scan after GitHub is disconnected in the app", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS });
    await integrations.disconnectGitHub(actors.admin, ORG);
    await expect(services.scans.start(actors.maintainer, ORG, { repositoryId })).rejects.toMatchObject({ code: "conflict" });
    expect(await findingsOf(ORG)).toEqual([]);
  });

  it("refuses to scan a sample repository left by the removed demo mode (no built-in sample data)", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS });
    const real = (await services.repos.repositories.get(ORG, repositoryId))!.data;
    store.docs.set(orgDoc(ORG, "repositories", "legacy-demo").path, { ...real, provider: "demo", demo: true, owner: "demo", name: "acme-storefront", fullName: "demo/acme-storefront" });
    const { scan: result } = await scan("legacy-demo");
    expect(result.status).toBe("failed");
    expect(result.errors.at(-1)?.code).toBe("SOURCE_UNAVAILABLE");
    expect(result).toMatchObject({ filesScanned: 0, flagsDetected: 0, findingsGenerated: 0 });
    expect(await findingsOf(ORG)).toEqual([]);
  });

  it("only members with scan permission can scan, and only their own organization's repositories", async () => {
    const repositoryId = await importRepo("shop", { "src/pay.ts": PAY_TS });
    await expect(services.scans.start(actors.viewer, ORG, { repositoryId })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.scans.start(actors.outsider, ORG, { repositoryId })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.scans.start(actors.outsider, OTHER_ORG, { repositoryId })).rejects.toMatchObject({ code: "not-found" });
  });
});
