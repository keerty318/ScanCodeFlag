// Manual, read-only scan of real repositories the GitHub App installation authorizes.
// Runs the production scan pipeline against GitHub with an in-memory database and file
// store: nothing is written to GitHub, Firestore or Storage. Never prints secrets.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding } from "@/domain/models";
import { fileCoverageCollection } from "@/domain/scans/artifacts";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { parsePrivateKey } from "@/lib/integrations/github/config";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { findInstallationForRepository, listAppInstallations, listAuthorizedRepositories, memoizedRepositoryLister } from "@/lib/integrations/github/installations";
import { createAiService } from "@/lib/ai";
import { parseServerEnv } from "@/lib/env/server";
import { MemoryDataStore } from "../../tests/support/memory-data-store";
import { MemoryFileStore } from "../../tests/support/memory-file-store";
import { actors, ORG, setup } from "../../tests/support/seed";

let provider: RepositoryProvider;
let store: MemoryDataStore;
vi.mock("@/lib/integrations/registry", () => ({
  getRepositoryProvider: () => provider,
  isProviderConfigured: () => true,
}));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));

const OUT_DIR = join(tmpdir(), "scancodeflag-live-scan");

/**
 * Counts GitHub API calls by method. Read-only: anything but a GET, other than
 * minting the installation token, is refused before it is sent (and the run
 * also asserts afterwards that no write happened).
 */
function countingFetch() {
  const calls: { method: string; path: string; status: number }[] = [];
  const refused: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && !(method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname))) {
      refused.push(`${method} ${url.pathname}`);
      throw new Error(`Read-only live scan refused a GitHub write: ${method} ${url.pathname}`);
    }
    const res = await fetch(input, init);
    calls.push({ method, path: url.pathname, status: res.status });
    return res;
  }) as typeof fetch;
  return { impl, calls, refused };
}

it("scans authorized repositories read-only", async () => {
  // .env.local is read into memory only (Next skips it under NODE_ENV=test); values are never printed.
  const envFile = join(process.cwd(), ".env.local");
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;
  const appId = process.env.GITHUB_APP_ID;
  const key = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!appId || !key)
    throw new Error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be set in .env.local.");
  const net = countingFetch();
  const auth = new GitHubAppAuth({
    appId,
    privateKey: parsePrivateKey(key),
    apiUrl: "https://api.github.com",
    fetchImpl: net.impl,
  });
  provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth,
    fetchImpl: net.impl,
  });
  mkdirSync(OUT_DIR, { recursive: true });

  // Which repositories do the App's (non-suspended) installations authorize? Same validated lookup as verify:github-pr-live.
  const installations = await listAppInstallations({ apiUrl: "https://api.github.com", appJwt: auth.appJwt(), fetchImpl: net.impl }).catch((error: unknown) => {
    throw new Error(`${error instanceof Error ? error.message : "Listing the App's installations failed."} Nothing was scanned.`);
  });
  // One request per installation page, shared by the authorized list and the per-repository lookup.
  const listRepositories = memoizedRepositoryLister((installationId: string, page: number) => provider.listRepositories({ provider: "github", installationId }, page));
  const accountOf = new Map(installations.map((i) => [i.id, i.accountLogin ?? "?"]));
  const authorized: {
    installationId: string;
    account: string;
    fullName: string;
    language: string | null;
    size: number | null;
  }[] = (await listAuthorizedRepositories(installations, listRepositories)).map(({ installationId, repository }) => ({
    installationId,
    account: accountOf.get(installationId) ?? "?",
    fullName: `${repository.owner}/${repository.name}`,
    language: repository.primaryLanguage,
    size: null,
  }));
  writeFileSync(join(OUT_DIR, "authorized.json"), JSON.stringify(authorized, null, 1));

  const wanted = (process.env.LIVE_REPOS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const summary: unknown[] = [];
  for (const fullName of wanted) {
    const installationId = await findInstallationForRepository(installations, fullName, listRepositories);
    const target = installationId ? authorized.find((a) => a.installationId === installationId && a.fullName.toLowerCase() === fullName.toLowerCase()) : undefined;
    if (!target) {
      summary.push({
        repository: fullName,
        error: "Not authorized by the GitHub App installation; not scanned.",
      });
      continue;
    }
    const started = Date.now();
    const seeded = setup(() => new Date());
    store = seeded.store;
    const files = new MemoryFileStore();
    const queue = new InMemoryScanQueue();
    const { githubSources } = await import("@/lib/scans");
    const services = createDomainServices(store, files, seeded.now, queue, githubSources);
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
        ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, createAiService(parseServerEnv({ AI_PROVIDER_API_KEY: process.env.AI_PROVIDER_API_KEY, AI_PROVIDER_BASE_URL: process.env.AI_PROVIDER_BASE_URL, AI_PROVIDER_MODEL: process.env.AI_PROVIDER_MODEL })), files),
        logger: new MemoryLogger(),
        now: seeded.now,
      }),
      queue,
    );
    // The App installation itself is the authorization (local harness: no OAuth user step).
    await integrations.completeGitHubInstallation(actors.admin, ORG, target.installationId, null);
    const [owner, name] = target.fullName.split("/") as [string, string];
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner,
      name,
    });
    const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
    await queue.drain((job) => runner.runStep(job), 100_000);
    const scan = (await services.repos.scans.get(ORG, scanId))!.data;
    const findings = (await store.query(orgCollection(ORG, "codeFindings"))).map(
      (d) => d.data as CodeFinding,
    );
    const flags = (await store.query(orgCollection(ORG, "flags"))).map(
      (d) => (d.data as { key: string }).key,
    );
    const coverageEntries = (await store.query(fileCoverageCollection(ORG, scanId))).flatMap(
      (d) => d.data.entries,
    );
    const count = <T>(xs: T[], key: (x: T) => string) =>
      xs.reduce<Record<string, number>>(
        (acc, x) => ((acc[key(x)] = (acc[key(x)] ?? 0) + 1), acc),
        {},
      );
    let csv:
      | { rows: number; bytes: number; header: string; byRemovalStatus: Record<string, number> }
      | { error: string };
    try {
      const report = await services.reports.scanCsv(actors.viewer, ORG, scanId);
      const lines = report.csv.replace(/^﻿/, "").trim().split("\r\n");
      writeFileSync(join(OUT_DIR, report.fileName), report.csv);
      csv = {
        rows: report.rows,
        bytes: Buffer.byteLength(report.csv),
        header: lines[0]!,
        byRemovalStatus: count(lines.slice(1), (l) => l.split(",").at(-3) ?? "?"),
      };
    } catch (error) {
      csv = { error: error instanceof Error ? error.message : String(error) };
    }
    summary.push({
      repository: target.fullName,
      commitSha: scan.commitSha,
      branch: scan.branch,
      status: scan.status,
      durationSeconds: Math.round((Date.now() - started) / 1000),
      coverage: scan.coverage,
      failedFiles: coverageEntries.filter((e) => e.status === "failed"),
      codeAnalysis: scan.codeAnalysis,
      flagsDetected: flags.length,
      flags: flags.slice(0, 30),
      codeFindings: {
        total: findings.length,
        byKind: count(findings, (f) => f.kind),
        byUsageStatus: count(findings, (f) => f.usageStatus),
        byLanguage: count(findings, (f) => f.language ?? "?"),
        actionable: findings.filter((f) => f.actionable).length,
        examples: findings
          .slice(0, 40)
          .map((f) => ({
            rule: f.rule,
            language: f.language,
            kind: f.kind,
            symbol: f.symbol,
            file: f.filePath,
            lines: [f.startLine, f.endLine],
            usageStatus: f.usageStatus,
            evidence: f.evidence,
            actionable: f.actionable,
            reviewOnly: f.reviewOnlyReason,
          })),
      },
      warnings: scan.warnings.map((w) => `${w.code}: ${w.message}`),
      errors: scan.errors.map((e) => `${e.code}: ${e.message}`),
      csv,
    });
  }
  const writes = net.calls.filter((c) => c.method !== "GET" && !/\/access_tokens$/.test(c.path));
  writeFileSync(
    join(OUT_DIR, "summary.json"),
    JSON.stringify(
      {
        authorizedRepositories: authorized.map((a) => `${a.fullName} (${a.language ?? "?"})`),
        githubRequests: net.calls.length,
        githubWrites: writes,
        results: summary,
      },
      null,
      1,
    ),
  );
  // Read-only: the only non-GET call allowed is minting the installation token.
  expect(net.refused).toEqual([]);
  expect(writes).toEqual([]);
});
