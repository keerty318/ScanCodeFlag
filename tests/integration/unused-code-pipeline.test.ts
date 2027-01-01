// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding, Scan } from "@/domain/models";
import { coverageBuckets } from "@/domain/scans/coverage";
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
import { actors, ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * The static answer-key fixture (tests/fixtures/sample-repos/unused-code-static)
 * through the real scan pipeline: production GitHub provider and App auth
 * against the simulated GitHub API, the scan stages, and an in-memory store.
 * Checks what is persisted (findings, coverage) and that a scan never writes to
 * GitHub. Simulated GitHub only: no real repository is involved.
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

function fixtureFiles(name: string): Record<string, string> {
  const root = join(__dirname, "..", "fixtures", "sample-repos", name);
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(root, full).split("\\").join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  delete out["expected.json"];
  return out;
}

let scan: Scan;
let findings: (CodeFinding & { id: string })[];

beforeAll(async () => {
  sim = simulatedGitHub();
  sim.world.repos.get("ada-gh/shop")!.files = {
    ...fixtureFiles("unused-code-static"),
    // One file in a language without an analyzer, one binary file.
    "scripts/deploy.rb": "puts 'deploy'\n",
    "public/logo.png": "PNG",
  };
  const fetchImpl = sim.fetchImpl;
  provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth: new GitHubAppAuth({
      appId: "1234",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl,
    }),
    fetchImpl,
    sleep: async () => undefined,
  });
  let clock = Date.parse("2026-03-01T12:00:00Z");
  const seeded = setup(() => new Date((clock += 1000)));
  store = seeded.store;
  const files = new MemoryFileStore();
  const queue = new InMemoryScanQueue();
  const services = createDomainServices(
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
  const runner = new ScanRunner(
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
      fetchImpl,
    },
    "code-ada",
    "111",
  );
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
  const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
    owner: "ada-gh",
    name: "shop",
  });
  sim.world.writes.length = 0;
  const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
  await queue.drain((job) => runner.runStep(job), 300);
  scan = (await services.repos.scans.get(ORG, scanId))!.data;
  findings = (await store.query(orgCollection(ORG, "codeFindings"))).map((d) => ({
    id: d.id,
    ...(d.data as CodeFinding),
  }));
});

const find = (kind: string, file: string, symbol: string | null = null) =>
  findings.find((f) => f.kind === kind && f.filePath === file && f.symbol === symbol);

describe("unused-code analysis through the scan pipeline (simulated GitHub)", () => {
  it("completes and records accurate coverage buckets", () => {
    expect(scan.status).toBe("completed");
    expect(coverageBuckets(scan.coverage!)).toEqual({
      discovered: 18, // 16 fixture files + 2 added above
      fullyAnalyzed: 12, // .ts/.tsx/.js sources
      partiallyAnalyzed: 4, // package.json, tsconfig.json, ormconfig.json, src/config/handlers.json: references only
      unsupported: 1, // scripts/deploy.rb
      skipped: 1, // public/logo.png
      failed: 0,
    });
    expect(scan.coverage!.complete).toBe(true);
  });

  it("persists findings with commit, location, symbol, usage, reference count, evidence and deletion risk", () => {
    const orphan = find("unused_file", "src/orphan.ts")!;
    expect(orphan).toMatchObject({
      isUsed: false,
      referenceCount: 0,
      evidence: "strong",
      actionable: true,
      commitSha: scan.commitSha,
      branch: "main",
      startLine: 1,
    });
    expect(find("unused_declaration", "src/lib/money.ts", "legacyFormat")).toMatchObject({
      isUsed: false,
      referenceCount: 0,
      symbolKind: "function",
      startLine: 9,
      deletionRisk: "low",
      usageStatus: "confirmed_unused",
    });
    // Reflection / configuration-glob cases are stored as undecided, review only, with the evidence.
    const entity = find("unused_file", "src/entities/user.entity.ts")!;
    expect(entity).toMatchObject({ isUsed: null, actionable: false, evidence: "weak" });
    expect(entity.related.map((r) => r.path)).toContain("ormconfig.json");
    expect(find("unused_export", "src/lib/helpers.ts", "unusedHelper")!.related).toEqual([
      expect.objectContaining({ path: "src/index.ts", note: "imports it but never uses it" }),
    ]);
    // Used code is never stored as a finding.
    for (const [file, symbol] of [
      ["src/lib/money.ts", "formatPrice"],
      ["src/app/dashboard/page.tsx", "handleClick"],
      ["src/lazy/reports.ts", "loadReports"],
    ] as const) {
      expect(findings.filter((f) => f.filePath === file && f.symbol === symbol)).toEqual([]);
    }
    // isUsed=false only on strong evidence, for every stored finding.
    for (const f of findings) if (f.isUsed === false) expect(f.evidence).toBe("strong");
  });

  it("never writes to GitHub while analysing (nothing is deleted)", () => {
    expect(sim.world.writes).toEqual([]);
  });
});
