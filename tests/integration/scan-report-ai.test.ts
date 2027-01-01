// @vitest-environment node
import { createHash, generateKeyPairSync } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_SYSTEM_PROMPT, AiAnalysisService, SCAN_SUMMARY_SYSTEM_PROMPT, type AiServiceConfig } from "@/domain/ai/service";
import { AiError } from "@/domain/ai/types";
import { SettingsRepository } from "@/domain/data/repositories/settings";
import { DEFAULT_SETTINGS } from "@/domain/models";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding } from "@/domain/models";
import { SCAN_REPORT_COLUMNS } from "@/domain/reports/scan-report";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { settingsCodeExplainer } from "@/domain/scans/defaults";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { FakeAiProvider, validReply } from "../support/fake-ai-provider";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { parseCsv } from "../support/csv";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * The CSV report is an output of every finished scan, and AI explains every
 * potentially unused item before anyone decides on a deletion. Real pipeline,
 * simulated GitHub API, scripted AI provider; nothing is hardcoded in the report.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;

vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));
// The download route, with the session and service locator pointed at this test's services.
const routeState = vi.hoisted(() => ({ workspace: { status: "unauthenticated" } as Record<string, unknown> }));
vi.mock("@/lib/server/workspace", () => ({ getWorkspace: async () => routeState.workspace, toActor: (u: { uid: string; email: string; displayName: string }) => u }));
vi.mock("@/lib/server/services", () => ({ getDomainServices: () => services }));
const { githubSources } = await import("@/lib/scans");
const reportRoute = await import("@/app/api/scans/[scanId]/report/route");

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true }),
  "src/index.ts": 'import { formatPrice } from "./money";\nif (isFeatureEnabled("new_checkout")) console.log(formatPrice(5));\n',
  "src/money.ts": 'export function formatPrice(n: number) {\n  return `$${n}`;\n}\n\n/** Old helper. */\nfunction legacyFormat(n: number) {\n  return String(n);\n}\n\nconst started = Date.now();\n',
  "src/orphan.ts": "export function orphan() {\n  return 1;\n}\n",
  "index.html": '<script>if (remoteConfig.getBoolean("dark_mode")) document.body.classList.add("dark");</script>',
};

const CODE_REPLY = (recommendation: string) =>
  JSON.stringify({
    summary: "A small formatting helper that nothing in its file calls.",
    whatItDoes: "Converts a number to a string.",
    whySuspected: "It isn't exported and no reference to it was found in src/money.ts.",
    checked: ["References in src/money.ts", "Exports of src/money.ts"],
    risks: ["Code loading it by name would break."],
    additionalChecks: ["Search other repositories for legacyFormat."],
    recommendation,
  });

let files: MemoryFileStore;
let services: ReturnType<typeof createDomainServices>;

async function scanWith(aiProvider: FakeAiProvider | null, aiConfig: Partial<AiServiceConfig> = {}, options: { codeConsent?: boolean } = {}) {
  // A clock that moves forward, like real time (each read advances one second).
  let t = Date.parse("2026-03-01T12:00:00Z");
  const seeded = setup(() => new Date((t += 1000)));
  store = seeded.store;
  files = new MemoryFileStore();
  const queue = new InMemoryScanQueue();
  const aiService = aiProvider ? new AiAnalysisService({ provider: aiProvider, config: { maxAttempts: 1, ...aiConfig }, sleep: async () => undefined }) : null;
  services = createDomainServices(store, files, seeded.now, queue, githubSources, null, null, settingsCodeExplainer(store, aiService));
  const integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  const runner = new ScanRunner(
    new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, aiService, files),
      logger: new MemoryLogger(),
      now: seeded.now,
    }),
    queue,
  );
  if (aiProvider && options.codeConsent === false) {
    // A settings document from before consent was recorded: code sharing on, nobody confirmed it.
    const legacy = store.batch();
    new SettingsRepository(store).write(legacy, ORG, "ai", { ...DEFAULT_SETTINGS.ai, enabled: true, redactCode: false, codeSharingConsent: null }, actors.admin.uid);
    await legacy.commit();
  } else if (aiProvider) await services.settings.update(actors.admin, ORG, "ai", { enabled: true, redactCode: false }, { acknowledgeCodeSharing: true });
  const user = await verifyInstallationAccess({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "s", fetchImpl: sim.fetchImpl }, "code-ada", "111");
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
  const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" });
  const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
  await queue.drain((job) => runner.runStep(job), 400);
  return { scanId, repositoryId, scan: (await services.repos.scans.get(ORG, scanId))!.data };
}


const codeFindings = async () => (await store.query(orgCollection(ORG, "codeFindings"))).map((d) => ({ id: d.id, ...(d.data as CodeFinding) }));

beforeEach(() => {
  sim = simulatedGitHub();
  sim.world.repos.get("ada-gh/shop")!.files = { ...FILES };
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
});

describe("the CSV report is an output of every finished scan", () => {
  it("is generated and stored automatically, from the scan's real results, and opens in Excel", async () => {
    const { scanId, scan } = await scanWith(null);
    expect(scan.status).toBe("completed");
    expect(scan.report).toMatchObject({ path: `organizations/${ORG}/reports/scan-${scanId}.csv`, version: "scan-report-v4", scanStatus: "completed" });
    const bytes = files.objects.get(scan.report!.path)!.bytes;
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM for Excel
    const stored = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    expect(stored.split("\r\n")[0]!.replace("﻿", "")).toBe(SCAN_REPORT_COLUMNS.join(","));

    const rows = parseCsv(stored.replace("﻿", ""));
    expect(rows).toHaveLength(scan.report!.rows);
    expect(rows.every((r) => r.repositoryName === "ada-gh/shop" && r.branch === "main" && r.scanId === scanId)).toBe(true);

    // The first row states the scan's final status, commit and coverage.
    expect(rows[0]).toMatchObject({ symbolType: "scan", symbolName: "completed", filePath: "", isUsed: "", aiSummary: expect.stringContaining("AI explanations are off") });
    expect(rows[0]!.evidence).toContain(`scan completed at ${scan.completedAt!.toISOString().slice(0, 16)}`);
    expect(rows[0]!.evidence).toContain(`on commit ${scan.commitSha}`);

    const flag = rows.find((r) => r.symbolName === "new_checkout")!;
    expect(flag).toMatchObject({ symbolType: "feature_flag", filePath: "src/index.ts", lineNumber: "2", isUsed: "true", usageStatus: "referenced", referenceCount: "1", referencedBy: "src/index.ts:2", reviewStatus: "no_finding", removalStatus: "retained" });
    expect(flag.evidence).toContain("no usage logs matched (not evidence of zero usage)");
    expect(rows.find((r) => r.symbolName === "dark_mode")).toMatchObject({ symbolType: "feature_flag", filePath: "index.html", isUsed: "true" });

    const legacy = rows.find((r) => r.symbolName === "legacyFormat")!;
    expect(legacy).toMatchObject({
      symbolType: "function",
      filePath: "src/money.ts",
      lineNumber: "6",
      // Strong evidence: private to its module, no reference anywhere in the module, no dynamic evaluation.
      isUsed: "false",
      usageStatus: "confirmed_unused",
      referenceCount: "0",
      referencedBy: "",
      deletionRisk: "low",
      recommendedAction: "propose_deletion",
      reviewStatus: "open",
      removalStatus: "eligible_for_removal",
      aiSummary: "AI summary unavailable (AI is turned off for this organization).",
    });
    expect(Number(legacy.confidence)).toBeGreaterThanOrEqual(0.75);
    expect(legacy.evidence).toContain("nothing in the module refers to it");
    expect(legacy.evidence).toContain("rule javascript.unused-module-declaration");
    expect(legacy.evidence).toContain("lines 6-8");
    // Review-only: not proven unused, so never "false".
    expect(rows.find((r) => r.symbolName === "started")).toMatchObject({ symbolType: "variable", isUsed: "unknown", usageStatus: "potentially_unused", recommendedAction: "investigate", deletionRisk: "medium", removalStatus: "requires_review" });
    expect(rows.find((r) => r.symbolType === "file" && r.filePath === "src/orphan.ts" && r.usageStatus !== "referenced")).toMatchObject({ usageStatus: "potentially_unused" });
    // Retained items are listed too: formatPrice is imported by src/index.ts, and so is its file.
    expect(rows.find((r) => r.symbolName === "formatPrice")).toMatchObject({ symbolType: "function", usageStatus: "referenced", isUsed: "true", referenceCount: "1", referencedBy: "src/index.ts", removalStatus: "retained", evidence: "referenced by: src/index.ts" });
    expect(rows.find((r) => r.symbolType === "file" && r.filePath === "src/money.ts")).toMatchObject({ usageStatus: "referenced", removalStatus: "retained" });

    // The download serves this stored report (hash-checked), for members of the organization only.
    const download = await services.reports.scanCsv(actors.viewer, ORG, scanId);
    expect(download).toMatchObject({ regenerated: false, rows: scan.report!.rows });
    expect(download.csv).toBe(stored);
    await expect(services.reports.scanCsv(actors.outsider, ORG, scanId)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.reports.scanCsv(actors.outsider, OTHER_ORG, scanId)).rejects.toMatchObject({ code: "not-found" });
  });

  it("is regenerated when findings change after the scan, and when the stored file was tampered with", async () => {
    const { scanId } = await scanWith(null);
    const legacy = (await codeFindings()).find((f) => f.symbol === "legacyFormat")!;
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await services.codeCleanup.reject(actors.maintainer, ORG, { patchId, reason: "Kept on purpose" });
    const after = await services.reports.scanCsv(actors.viewer, ORG, scanId);
    expect(after.regenerated).toBe(true);
    expect(parseCsv(after.csv.replace("﻿", "")).find((r) => r.symbolName === "legacyFormat")!.removalStatus).toBe("rejected_kept");

    const path = (await services.repos.scans.get(ORG, scanId))!.data.report!.path;
    files.put(path, "organizationId\r\nforged\r\n", "text/csv");
    const repaired = await services.reports.scanCsv(actors.viewer, ORG, scanId);
    expect(repaired.regenerated).toBe(true);
    expect(repaired.csv).not.toContain("forged");
  });
});

describe("AI explains every potentially unused item", () => {
  it("saves a structured explanation for each finding during the scan, never recommending a deletion the analysis doesn't allow", async () => {
    const fake = new FakeAiProvider([(req) => (req.system === CODE_SYSTEM_PROMPT ? CODE_REPLY("propose_deletion") : validReply())]);
    const { scanId, scan } = await scanWith(fake);
    expect(scan.status).toBe("completed");
    const all = await codeFindings();
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((f) => f.aiSummary?.status === "succeeded")).toBe(true);
    const legacy = all.find((f) => f.symbol === "legacyFormat")!;
    expect(legacy.aiSummary).toMatchObject({ whatItDoes: "Converts a number to a string.", recommendation: "propose_deletion", additionalChecks: ["Search other repositories for legacyFormat."] });
    // "started" is review-only: the AI's propose_deletion is capped to investigate.
    expect(all.find((f) => f.symbol === "started")!.aiSummary!.recommendation).toBe("investigate");
    expect(all.find((f) => f.symbol === "started")!.actionable).toBe(false);

    // What the AI was sent: the evidence and checks, the actual code, and the review-only flag.
    const codeRequests = fake.requests.filter((r) => r.system === CODE_SYSTEM_PROMPT).map((r) => JSON.parse(r.user) as { symbol: string; reviewOnly: boolean; checked: string[]; snippet: string });
    expect(codeRequests).toHaveLength(all.length);
    const sent = codeRequests.find((r) => r.symbol === "legacyFormat")!;
    expect(sent.snippet).toContain("function legacyFormat");
    expect(sent.checked.join(" ")).toMatch(/Parsed \d+ TypeScript(, \d+ HTML)? file/);
    expect(codeRequests.find((r) => r.symbol === "started")!.reviewOnly).toBe(true);

    const rows = parseCsv((await services.reports.scanCsv(actors.viewer, ORG, scanId)).csv.replace("﻿", ""));
    expect(rows.find((r) => r.symbolName === "legacyFormat")!.aiSummary).toBe("A small formatting helper that nothing in its file calls. Recommendation: propose deletion.");
    // The AI never changes what may be deleted.
    expect(rows.find((r) => r.symbolName === "started")!.recommendedAction).toBe("investigate");
  });

  it("keeps the static-analysis results and says the summary is unavailable when the AI fails", async () => {
    const fake = new FakeAiProvider([(req) => (req.system === CODE_SYSTEM_PROMPT ? "not json at all" : validReply())]);
    const { scan, scanId } = await scanWith(fake);
    expect(scan.status).toBe("completed");
    expect(scan.warnings.map((w) => w.code)).toContain("AI_CODE_FAILED");
    const all = await codeFindings();
    expect(all.every((f) => f.aiSummary?.status === "failed")).toBe(true);
    expect(all.find((f) => f.symbol === "legacyFormat")).toMatchObject({ actionable: true, evidence: "strong" });
    const row = parseCsv((await services.reports.scanCsv(actors.viewer, ORG, scanId)).csv.replace("﻿", "")).find((r) => r.symbolName === "legacyFormat")!;
    expect(row.aiSummary).toMatch(/^AI summary unavailable \(failed:/);
    expect(row.recommendedAction).toBe("propose_deletion");
  });

  it("withholds code from the AI when the organization asks for it", async () => {
    const fake = new FakeAiProvider([(req) => (req.system === CODE_SYSTEM_PROMPT ? CODE_REPLY("investigate") : validReply())]);
    await scanWith(fake);
    await services.settings.update(actors.admin, ORG, "ai", { redactCode: true });
    const legacy = (await codeFindings()).find((f) => f.symbol === "legacyFormat")!;
    await services.codeCleanup.explain(actors.maintainer, ORG, legacy.id);
    const last = JSON.parse(fake.requests.at(-1)!.user) as { snippet: string };
    expect(last.snippet).toBe("[code withheld by organization settings]");
  });
});

describe("repository-level AI summary", () => {
  type SentContext = { codeFindings: { ref: string; symbol: string | null; reviewOnly: boolean }[]; flagFindings: { ref: string }[] };
  const SUMMARY = (keyPoints: { text: string; refs: string[] }[]) =>
    JSON.stringify({
      overview: "The scan found unused helpers in src/money.ts and an orphan file.",
      keyPoints,
      riskSummary: "Deleting code that is loaded by name would break callers outside the analysis.",
      cleanupSummary: "Only findings with strong evidence may be proposed for deletion, after approval.",
      uncertainty: "Usage data was not imported; callers outside the repository can't be seen.",
      nextSteps: ["Review the strong-evidence findings first."],
    });
  const summaryRequests = (fake: FakeAiProvider) => fake.requests.filter((r) => r.system === SCAN_SUMMARY_SYSTEM_PROMPT);
  /** Cites the real legacyFormat finding, plus refs the input never contained. */
  const citingReply = (req: { user: string }) => {
    const ctx = JSON.parse(req.user) as SentContext;
    const legacy = ctx.codeFindings.find((c) => c.symbol === "legacyFormat")!;
    return SUMMARY([
      { text: "legacyFormat has strong evidence of being unused.", refs: [legacy.ref, "c99"] },
      { text: "A finding the analysis never produced.", refs: ["f42"] },
      { text: "Coverage was complete for the analysed languages.", refs: [] },
    ]);
  };
  const routed = (summary: (req: { user: string }) => string) =>
    new FakeAiProvider([(req) => (req.system === SCAN_SUMMARY_SYSTEM_PROMPT ? summary(req) : req.system === CODE_SYSTEM_PROMPT ? CODE_REPLY("investigate") : validReply())]);

  it("summarises the persisted findings, cites only real findings by id, sends no code and keeps the CSV", async () => {
    const fake = routed(citingReply);
    const { scanId, scan } = await scanWith(fake);
    expect(scan.status).toBe("completed");
    const legacy = (await codeFindings()).find((f) => f.symbol === "legacyFormat")!;

    // Stored on the scan document, read back through the repository (schema-validated).
    const summary = (await services.repos.scans.get(ORG, scanId))!.data.aiSummary!;
    expect(summary).toMatchObject({ status: "succeeded", reason: null, provider: "fake", model: "fake-model-1", promptVersion: "scan-summary-v1", inputTokens: 120, outputTokens: 60, droppedReferences: 2 });
    expect(summary.overview).toBe("The scan found unused helpers in src/money.ts and an orphan file.");
    expect(summary.keyPoints).toEqual([
      { text: "legacyFormat has strong evidence of being unused.", refs: [{ kind: "code_finding", id: legacy.id, label: expect.stringContaining("legacyFormat in src/money.ts:6") }] },
      { text: "Coverage was complete for the analysed languages.", refs: [] },
    ]);
    const all = await codeFindings();
    expect(summary.basis).toEqual({ codeFindings: all.length, flagFindings: 0, sentCodeFindings: all.length, sentFlagFindings: 0 });

    // One summary request, made of stored analysis results: no source code, only this scan's findings.
    const [request] = summaryRequests(fake);
    expect(summaryRequests(fake)).toHaveLength(1);
    expect(request!.user).not.toMatch(/function legacyFormat|return String\(n\)|snippet/);
    const sent = JSON.parse(request!.user) as SentContext;
    expect(sent.codeFindings.map((c) => c.symbol).sort()).toEqual(all.map((f) => f.symbol).sort());
    expect(sent.codeFindings.find((c) => c.symbol === "started")!.reviewOnly).toBe(true);

    // Audited without the AI's text; the CSV report is still the scan's real results.
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).find((a) => a.data.action === "ai.scan_summary_generated")!.data;
    expect(audit.metadata).toMatchObject({ status: "succeeded", droppedReferences: 2, correlationId: scan.correlationId });
    expect(JSON.stringify(audit.metadata)).not.toContain("unused helpers");
    expect(scan.report).not.toBeNull();
    expect(parseCsv((await services.reports.scanCsv(actors.viewer, ORG, scanId)).csv.replace("﻿", "")).find((r) => r.symbolName === "legacyFormat")!.recommendedAction).toBe("propose_deletion");
  });

  it("stores the failure and keeps findings and the CSV when the summary reply is malformed", async () => {
    const fake = routed(() => '{"overview": "cut off');
    const { scanId, scan } = await scanWith(fake);
    expect(scan.status).toBe("completed");
    expect(scan.aiSummary).toMatchObject({ status: "failed", overview: null, keyPoints: [], reason: expect.stringMatching(/^AI summary unavailable: The AI reply (was not valid JSON|did not contain a JSON object)/) });
    expect(scan.warnings.find((w) => w.code === "AI_SUMMARY_FAILED")?.message).toMatch(/Findings and the CSV report are unaffected/);
    expect((await codeFindings()).find((f) => f.symbol === "legacyFormat")).toMatchObject({ actionable: true, aiSummary: { status: "succeeded" } });
    expect(scan.report).not.toBeNull();
    expect((await services.reports.scanCsv(actors.viewer, ORG, scanId)).rows).toBe(scan.report!.rows);
  });

  it("keeps deterministic findings and generates the CSV when every AI call fails", async () => {
    const fake = new FakeAiProvider([new AiError("provider_error", "The AI provider returned HTTP 500.", { retryable: true, status: 500 })]);
    const { scan } = await scanWith(fake);
    expect(["completed", "partially_completed"]).toContain(scan.status);
    expect(scan.aiSummary).toMatchObject({ status: "failed", reason: "AI summary unavailable: The AI provider returned HTTP 500." });
    expect(scan.report).not.toBeNull();
    expect((await codeFindings()).find((f) => f.symbol === "legacyFormat")).toMatchObject({ actionable: true, evidence: "strong", aiSummary: { status: "failed" } });
  });

  it("records why there is no summary when AI is off or no key is configured", async () => {
    const off = await scanWith(null);
    expect(off.scan.aiSummary).toMatchObject({ status: "disabled", reason: expect.stringContaining("AI explanations are off for this organization"), overview: null });
    expect(off.scan.report).not.toBeNull();

    const noKey = new FakeAiProvider([validReply()], false);
    const unavailable = await scanWith(noKey);
    expect(unavailable.scan.aiSummary).toMatchObject({ status: "unavailable", reason: expect.stringContaining("AI_PROVIDER_API_KEY") });
    expect(unavailable.scan.report).not.toBeNull();
    expect(noKey.callCount).toBe(0);
  });

  it("stops sending once the scan's token budget is spent, and says so", async () => {
    const fake = routed(citingReply);
    // The fake reports 180 tokens per call: the first batch of explanations exceeds this budget.
    const { scan } = await scanWith(fake, { maxTokensPerScan: 300 });
    expect(summaryRequests(fake)).toHaveLength(0);
    expect(fake.requests.filter((r) => r.system === CODE_SYSTEM_PROMPT).length).toBeLessThanOrEqual(4);
    expect(scan.aiSummary).toMatchObject({ status: "skipped", reason: expect.stringContaining("AI_MAX_TOKENS_PER_SCAN") });
    expect(scan.warnings.map((w) => w.code)).toContain("AI_SUMMARY_SKIPPED");
    expect(scan.report).not.toBeNull();
  });

  it("withholds code until consent is recorded, and never sends credentials from the repository", async () => {
    const secret = "sk-proj-Zx81abcdefghijklmnop";
    sim.world.repos.get("ada-gh/shop")!.files["src/keys.ts"] = `function legacyClient() {\n  return connect("postgres://svc:Sup3rSecretPw@db/app", "${secret}");\n}\n`;

    const withheld = routed(citingReply);
    await scanWith(withheld, {}, { codeConsent: false });
    const codeSent = withheld.requests.filter((r) => r.system === CODE_SYSTEM_PROMPT).map((r) => JSON.parse(r.user) as { snippet: string });
    expect(codeSent.length).toBeGreaterThan(0);
    expect(codeSent.every((r) => r.snippet === "[code withheld by organization settings]")).toBe(true);

    const consented = routed(citingReply);
    await scanWith(consented);
    const legacyClient = consented.requests.map((r) => r.user).find((u) => u.includes("function legacyClient"));
    expect(legacyClient).toBeDefined(); // code is sent once an admin confirmed it...
    for (const r of [...withheld.requests, ...consented.requests]) {
      // ...but never the credentials in it (neither to explanations nor to the summary).
      expect(r.user).not.toContain(secret);
      expect(r.user).not.toContain("Sup3rSecretPw");
    }
  });
});

describe("downloading the report through the API route", () => {
  const get = (scanId: string) => reportRoute.GET(new NextRequest(`https://flags.example.com/api/scans/${scanId}/report`), { params: Promise.resolve({ scanId }) });
  const signedIn = (user: { uid: string; email: string; displayName: string }, orgId: string) => {
    routeState.workspace = { status: "ready", user, active: { organization: { id: orgId } } };
  };

  it("serves the stored report, whose rows are exactly the scan's saved findings", async () => {
    const { scanId, scan } = await scanWith(null);
    signedIn(actors.viewer, ORG);
    const res = await get(scanId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="scancodeflag-ada-gh-shop-[\w-]+\.csv"$/);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Byte-for-byte the file stored in Storage, whose hash is recorded on the scan.
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(scan.report!.sha256);
    const rows = parseCsv(new TextDecoder().decode(bytes));
    expect(rows).toHaveLength(scan.report!.rows);

    // Every saved unused-code finding is in the file with its stored values, and nothing else is.
    const saved = await codeFindings();
    const findingRows = rows.filter((r) => !["scan", "feature_flag"].includes(r.symbolType!) && r.usageStatus !== "referenced");
    expect(findingRows).toHaveLength(saved.length);
    for (const f of saved) {
      const row = findingRows.find((r) => r.filePath === f.filePath && r.lineNumber === String(f.startLine))!;
      expect(row).toMatchObject({ isUsed: f.isUsed === false ? "false" : "unknown", deletionRisk: f.deletionRisk, reviewStatus: f.status, referenceCount: f.referenceCount === null ? "" : String(f.referenceCount) });
    }
  });

  it("refuses anonymous users, other organizations, bad ids and unfinished scans", async () => {
    const { scanId } = await scanWith(null);
    routeState.workspace = { status: "unauthenticated" };
    expect((await get(scanId)).status).toBe(401);
    routeState.workspace = { status: "no-organization" };
    expect((await get(scanId)).status).toBe(403);
    signedIn(actors.viewer, ORG);
    expect((await get("../../etc")).status).toBe(404);
    // The scan is looked up only inside the caller's active organization.
    signedIn(actors.outsider, OTHER_ORG);
    expect((await get(scanId)).status).toBe(404);

    signedIn(actors.maintainer, ORG);
    const repositoryId = (await services.repos.scans.get(ORG, scanId))!.data.repositoryId;
    const running = await services.scans.start(actors.maintainer, ORG, { repositoryId });
    const res = await get(running.scanId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The report is generated when the scan finishes." });
  });

  it("regenerates instead of serving a file that no longer matches the saved findings", async () => {
    const { scanId } = await scanWith(null);
    const legacy = (await codeFindings()).find((f) => f.symbol === "legacyFormat")!;
    const { patchId } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [legacy.id] });
    await services.codeCleanup.reject(actors.maintainer, ORG, { patchId, reason: "Kept on purpose" });
    signedIn(actors.viewer, ORG);
    const rows = parseCsv(await (await get(scanId)).text());
    expect(rows.find((r) => r.symbolName === "legacyFormat")).toMatchObject({ reviewStatus: "rejected", removalStatus: "rejected_kept" });
  });
});
