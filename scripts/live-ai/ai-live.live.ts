// @vitest-environment node
// Manual check of the real AI provider (never part of `npm test`): runs the static answer-key
// fixture through the production scan pipeline with the provider configured in .env.local and
// reports what came back. Opt-in, because it spends tokens: AI_LIVE_ALLOW_CALLS=yes npm run verify:ai-live
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding } from "@/domain/models";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { keyEndpointMismatch, resolveAiBaseUrl } from "@/domain/ai/providers";
import { createAiService } from "@/lib/ai";
import { parseServerEnv } from "@/lib/env/server";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { MemoryDataStore } from "../../tests/support/memory-data-store";
import { MemoryFileStore } from "../../tests/support/memory-file-store";
import { actors, ORG, setup } from "../../tests/support/seed";
import { simulatedGitHub } from "../../tests/support/simulated-github";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");

let provider: RepositoryProvider;
let store: MemoryDataStore;
vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));
const { githubSources } = await import("@/lib/scans");

/** The fixture is this project's own test code (not a private repository), so sending excerpts needs no customer consent. */
function fixtureFiles(): Record<string, string> {
  const root = join(process.cwd(), "tests", "fixtures", "sample-repos", "unused-code-static");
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

describe("real AI provider", () => {
  it("explains and summarises real analyzer findings", async () => {
    const env = parseServerEnv(process.env);
    if (!env.AI_PROVIDER_API_KEY) throw new Error("AI_PROVIDER_API_KEY is not set (in .env.local or the environment); nothing was sent.");
    if (process.env.AI_LIVE_ALLOW_CALLS !== "yes") throw new Error("Set AI_LIVE_ALLOW_CALLS=yes to allow real (billed) AI calls; nothing was sent.");
    const mismatch = keyEndpointMismatch(resolveAiBaseUrl(env), env.AI_PROVIDER_API_KEY);
    if (mismatch) throw new Error(mismatch);
    const key = env.AI_PROVIDER_API_KEY;

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sim = simulatedGitHub();
    sim.world.repos.get("ada-gh/shop")!.files = fixtureFiles();
    provider = new GitHubRepositoryProvider({
      apiUrl: "https://api.github.com",
      auth: new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl }),
      fetchImpl: sim.fetchImpl,
      sleep: async () => undefined,
    });
    const seeded = setup(() => new Date());
    store = seeded.store;
    const files = new MemoryFileStore();
    const queue = new InMemoryScanQueue();
    const ai = createAiService(env);
    const services = createDomainServices(store, files, seeded.now, queue, githubSources);
    const integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
    const runner = new ScanRunner(
      new ScanWorker({ store, repos: services.repos, flags: services.flags, findings: services.findings, ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, ai, files), logger: new MemoryLogger(), now: seeded.now }),
      queue,
    );
    await services.settings.update(actors.admin, ORG, "ai", { enabled: true, redactCode: false }, { acknowledgeCodeSharing: true });
    const user = await verifyInstallationAccess({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "s", fetchImpl: sim.fetchImpl }, "code-ada", "111");
    await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" });
    const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
    await queue.drain((job) => runner.runStep(job), 1000);

    const scan = (await services.repos.scans.get(ORG, scanId))!.data;
    const findings = (await store.query(orgCollection(ORG, "codeFindings"))).map((d) => ({ id: d.id, ...(d.data as CodeFinding) }));
    const ids = new Set(findings.map((f) => f.id));
    const report = {
      provider: ai.provider.id,
      configuredModel: ai.provider.model,
      scan: { status: scan.status, warnings: scan.warnings.map((w) => `${w.code}: ${w.message}`) },
      explanations: findings.map((f) => ({ id: f.id, symbol: f.symbol, filePath: f.filePath, actionable: f.actionable, ai: f.aiSummary && { status: f.aiSummary.status, model: f.aiSummary.model, summary: f.aiSummary.summary, recommendation: f.aiSummary.recommendation, error: f.aiSummary.error, tokens: [f.aiSummary.inputTokens, f.aiSummary.outputTokens] } })),
      repositorySummary: scan.aiSummary,
      csv: scan.report && { rows: scan.report.rows, sha256: scan.report.sha256 },
    };
    const out = join(tmpdir(), "scancodeflag-ai-live");
    mkdirSync(out, { recursive: true });
    const text = JSON.stringify(report, null, 2);
    expect(text).not.toContain(key); // the key never reaches the report
    writeFileSync(join(out, "report.json"), text);
    console.log(`AI live check: provider ${report.provider}, model ${scan.aiSummary?.model ?? report.configuredModel}; report written to ${join(out, "report.json")}`);

    expect(findings.length).toBeGreaterThan(0);
    expect(scan.report).not.toBeNull(); // the CSV is generated whatever the AI does
    const failed = findings.filter((f) => f.aiSummary?.status !== "succeeded");
    expect(failed.map((f) => `${f.symbol ?? f.filePath}: ${f.aiSummary?.error ?? "no summary"}`)).toEqual([]);
    expect(scan.aiSummary?.reason ?? null).toBeNull();
    expect(scan.aiSummary?.status).toBe("succeeded");
    // Every citation points at a finding the analysis produced.
    for (const p of scan.aiSummary!.keyPoints) for (const r of p.refs) if (r.kind === "code_finding") expect(ids.has(r.id)).toBe(true);
    // Review-only findings never get a deletion recommendation.
    for (const f of findings) if (!f.actionable) expect(f.aiSummary?.recommendation).not.toBe("propose_deletion");
  });
});
