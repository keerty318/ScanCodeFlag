import { beforeEach, describe, expect, it } from "vitest";
import { orgCollection, orgDoc, usageAggregatesCollection } from "@/domain/data/collections";
import { docRef } from "@/domain/data/store";
import { flagIdForKey, repositoryIdFor } from "@/domain/data/ids";
import { InMemoryRepositorySource, type RepositorySource } from "@/domain/detection/sources";
import { ProviderRateLimitError } from "@/domain/integrations/repository-provider";
import { SCAN_STAGE_TRANSITIONS, statusForStage, type Scan, type WorkStage } from "@/domain/models";
import { flagStatesCollection } from "@/domain/scans/artifacts";
import { AiAnalysisService, SYSTEM_PROMPT } from "@/domain/ai/service";
import { AI_PROMPT_VERSION, AiError } from "@/domain/ai/types";
import { defaultPipelinePorts, settingsAiEnricher } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { StageError, type ScanPipelinePorts, type ScanSourceFactory } from "@/domain/scans/ports";
import { progressFor } from "@/domain/scans/progress";
import { InMemoryScanQueue, type ScanJob } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { MemoryDataStore } from "../support/memory-data-store";
import { FakeAiProvider, validReply } from "../support/fake-ai-provider";
import { actors, ORG } from "../support/seed";

const FILES: Record<string, string> = {
  "src/a.ts": 'if (isFeatureEnabled("checkout.v2")) { go(); }',
  "src/b.ts": 'const banner = ldClient.boolVariation("old.banner", ctx, false);',
  "src/c.ts": 'if (isFeatureEnabled("checkout.v2")) { again(); }',
  "src/d.ts": "isFeatureEnabled(dynamicName);",
  "src/e.py": 'if is_feature_enabled("reports.v2"):\n    pass',
  "README.md": "# not scanned",
};

let clock: Date;
let store: MemoryDataStore;
let queue: InMemoryScanQueue;
let services: ReturnType<typeof createDomainServices>;
let logger: MemoryLogger;
let repositoryId: string;
let source: RepositorySource;
let ports: ScanPipelinePorts;

const now = () => clock;
const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

const sources: ScanSourceFactory = { open: async () => source };

function worker(id = "w1", overrides: Partial<ScanPipelinePorts> = {}) {
  return new ScanWorker({
    store,
    repos: services.repos,
    flags: services.flags,
    findings: services.findings,
    ports: { ...ports, ...overrides },
    logger,
    config: { batchSize: 2, leaseMs: 60_000, retryBaseMs: 1_000 },
    now,
    workerId: id,
  });
}

async function scanDoc(scanId: string): Promise<Scan> {
  return (await services.repos.scans.get(ORG, scanId))!.data;
}

async function startScan(key?: string) {
  return services.scans.start(actors.maintainer, ORG, { repositoryId, idempotencyKey: key });
}

/** Runs queued jobs through a runner until idle. */
async function drain(runner = new ScanRunner(worker(), queue), max = 100) {
  return queue.drain((job) => runner.runStep(job), max);
}

function addMember(uid: string, role: "admin" | "maintainer" | "viewer") {
  store.docs.set(orgDoc(ORG, "members", uid).path, {
    organizationId: ORG,
    uid,
    role,
    email: `${uid}@acme.dev`,
    displayName: uid,
    joinedAt: clock,
    invitedBy: null,
  });
}

async function seedUsage(
  flagKey: string,
  evaluations: number,
  enabled: number,
  lastSeenDaysAgo: number,
) {
  const importId = "imp1";
  store.docs.set(orgDoc(ORG, "usageImports", importId).path, {
    organizationId: ORG,
    format: "csv",
    fileName: "usage.csv",
    status: "completed",
    uploadedBy: "maint",
    createdAt: clock,
    updatedAt: clock,
  });
  const last = new Date(clock.getTime() - lastSeenDaysAgo * 86_400_000);
  store.docs.set(
    docRef(usageAggregatesCollection(ORG, importId), `agg-${flagKey.replace(/\W/g, "")}`).path,
    {
      organizationId: ORG,
      importId,
      flagKey,
      environment: "production",
      repositoryId: null,
      evaluations,
      enabledEvaluations: enabled,
      disabledEvaluations: evaluations - enabled,
      uniqueActors: 3,
      firstSeenAt: new Date(clock.getTime() - 30 * 86_400_000),
      lastSeenAt: last,
      createdAt: clock,
    },
  );
}

beforeEach(async () => {
  clock = new Date("2026-06-01T12:00:00Z");
  store = new MemoryDataStore(now);
  queue = new InMemoryScanQueue();
  logger = new MemoryLogger();
  services = createDomainServices(store, undefined, now, queue);
  for (const [uid, role] of [
    ["admin", "admin"],
    ["maint", "maintainer"],
    ["viewer", "viewer"],
  ] as const)
    addMember(uid, role);
  await services.repositories.connect(actors.admin, ORG, {
    provider: "github",
    owner: "acme",
    name: "web",
    defaultBranch: "main",
  });
  repositoryId = repositoryIdFor("github", "acme", "web");
  source = new InMemoryRepositorySource(FILES);
  ports = defaultPipelinePorts(store, services.repos, sources, now);
});

// ================================================================ happy path

describe("full lifecycle", () => {
  it("goes created → queued → every work stage → completed, persisting progress and counters", async () => {
    const { scanId, created } = await startScan();
    expect(created).toBe(true);
    expect(await scanDoc(scanId)).toMatchObject({
      currentStage: "queued",
      status: "pending",
      progress: 2,
    });
    expect(queue.jobs.map((j) => j.job.stage)).toEqual(["fetching_repository"]);

    await drain();
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({
      currentStage: "completed",
      status: "completed",
      progress: 100,
      totalFiles: 5,
      filesScanned: 5,
      flagsDetected: 3,
      lease: null,
      checkpoint: null,
      degradedStages: [],
    });
    expect(scan.findingsGenerated).toBeGreaterThanOrEqual(0);
    expect(scan.startedAt).toBeInstanceOf(Date);
    expect(scan.completedAt).toBeInstanceOf(Date);
    expect(scan.durationMs).toBeGreaterThanOrEqual(0);
    expect(scan.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["DYNAMIC_REFERENCES", "NO_USAGE_DATA", "AI_DISABLED"]),
    );

    const stages = logger.entries
      .filter((e) => e.message === "Scan step started")
      .map((e) => e.stage);
    expect(stages).toEqual([
      "fetching_repository",
      "detecting_flags",
      "detecting_flags",
      "detecting_flags",
      "loading_usage_logs",
      "computing_metrics",
      "ai_enrichment",
      "generating_findings",
    ]);
    expect((await services.repos.repositories.get(ORG, repositoryId))?.data).toMatchObject({
      lastScanId: scanId,
      flagCount: 3,
    });
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);
    expect(audit).toEqual(expect.arrayContaining(["scan.requested", "scan.completed"]));
  });

  it("records every reference once, syncs flags and writes findings tagged with the scan", async () => {
    await seedUsage("old.banner", 0, 0, 200);
    const { scanId } = await startScan();
    await drain();
    const states = await store.query(flagStatesCollection(ORG, scanId));
    const refs = Object.fromEntries(states.map((s) => [s.data.flagKey, s.data.references.length]));
    expect(refs).toEqual({ "checkout.v2": 2, "old.banner": 1, "reports.v2": 1 });
    expect((await services.repos.flags.getByKey(ORG, "checkout.v2"))?.data).toMatchObject({
      referenceCount: 2,
      repositoryIds: [repositoryId],
    });
    const findings = await store.query(orgCollection(ORG, "findings"));
    for (const f of findings) expect(f.data.scanId).toBe(scanId);
  });

  it("analyses flags that disappeared from code: Unknown without usage data, Unused with it", async () => {
    await services.flags.recordObservations(ORG, [
      { key: "legacy.gone", repositoryId, branch: "main", source: "scan" },
    ]);
    const first = await startScan();
    await drain();
    const conservative = (await store.query(flagStatesCollection(ORG, first.scanId))).find(
      (s) => s.data.flagKey === "legacy.gone",
    );
    // No usage data at all: never conclude from missing data alone.
    expect(conservative?.data.result?.classification).toBe("unknown");

    await seedUsage("checkout.v2", 500, 250, 1); // the org now has usage data; legacy.gone has zero evaluations
    const second = await startScan();
    await drain();
    const state = (await store.query(flagStatesCollection(ORG, second.scanId))).find(
      (s) => s.data.flagKey === "legacy.gone",
    );
    expect(state?.data.result?.classification).toBe("unused");
    const findings = await store.query(orgCollection(ORG, "findings"));
    expect(
      findings.some(
        (f) =>
          f.data.flagKey === "legacy.gone" &&
          f.data.type === "unused_flag" &&
          f.data.scanId === second.scanId,
      ),
    ).toBe(true);
  });

  it("writes dashboard data: enriched findings, flag health and a scan summary", async () => {
    await services.flags.recordObservations(ORG, [
      { key: "legacy.gone", repositoryId, branch: "main", source: "scan" },
    ]);
    await seedUsage("checkout.v2", 500, 250, 1);
    const { scanId } = await startScan();
    await drain();

    const scan = await scanDoc(scanId);
    expect(scan.summary).not.toBeNull();
    const summary = scan.summary!;
    expect(Object.values(summary.byClassification).reduce((a, b) => a + b, 0)).toBe(summary.flags);
    expect(summary.byClassification.unused).toBeGreaterThanOrEqual(1);
    expect(summary.cleanupOpportunities).toBeGreaterThanOrEqual(1);

    const findings = await store.query(orgCollection(ORG, "findings"));
    const unused = findings.find((f) => f.data.flagKey === "legacy.gone")!.data;
    expect(unused).toMatchObject({
      healthClassification: "unused",
      referenceCount: 0,
      sourceReferences: [],
      lastDetectedAt: null,
    });
    expect(unused.usageSummary).toMatchObject({ evaluationCount: 0, environments: [] });

    const checkout = (await services.repos.flags.getByKey(ORG, "checkout.v2"))!.data;
    expect(checkout).toMatchObject({ lastScanId: scanId, evaluationCount: 500 });
    expect(checkout.healthClassification).not.toBe("unknown");
    expect(checkout.languages.length).toBeGreaterThan(0);
    expect(
      (await services.repos.flags.getByKey(ORG, "legacy.gone"))!.data.healthClassification,
    ).toBe("unused");
  });

  it("logs structured entries with the scan's correlation id", async () => {
    const { scanId } = await startScan();
    await drain();
    const { correlationId } = await scanDoc(scanId);
    expect(correlationId).toMatch(/^scn_[0-9a-f]{24}$/);
    expect(logger.entries.length).toBeGreaterThan(0);
    for (const e of logger.entries)
      expect(e).toMatchObject({
        correlationId,
        scanId,
        organizationId: ORG,
        severity: expect.any(String),
      });
  });
});

// ================================================================ persistence & resumability

describe("progress persistence and resumability", () => {
  it("checkpoints detection batches and reports per-file progress", async () => {
    const { scanId } = await startScan();
    const runner = new ScanRunner(worker(), queue);
    await queue.drain((j) => runner.runStep(j), 2); // fetching + first detecting batch
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({
      currentStage: "detecting_flags",
      filesScanned: 2,
      checkpoint: { stage: "detecting_flags", cursor: 2, batches: 1 },
    });
    expect(scan.progress).toBeGreaterThan(progressFor("detecting_flags", 0));
    expect(scan.progress).toBeLessThan(progressFor("loading_usage_logs", 0));
  });

  it("retries a transient failure with backoff and resumes from the checkpoint without double counting", async () => {
    let failures = 1;
    const flaky = new InMemoryRepositorySource(FILES);
    source = {
      listFiles: () => flaky.listFiles(),
      readFile: async (path) => {
        if (path === "src/c.ts" && failures-- > 0) throw new ProviderRateLimitError(null);
        return flaky.readFile(path);
      },
    };
    const { scanId } = await startScan();
    const runner = new ScanRunner(worker(), queue);
    const outcomes: string[] = [];
    await queue.drain(async (j) => outcomes.push((await runner.runStep(j)).outcome));
    expect(outcomes).toContain("retry_scheduled");
    const retry = queue.history.find((h) => h.job.attempt === 1)!;
    expect(retry.delayMs).toBe(1_000);
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({ currentStage: "completed", filesScanned: 5, attempt: 0 });
    expect(scan.errors).toEqual([
      expect.objectContaining({
        code: "PROVIDER_UNAVAILABLE",
        stage: "detecting_flags",
        retryable: true,
      }),
    ]);
    const states = await store.query(flagStatesCollection(ORG, scanId));
    expect(states.find((s) => s.data.flagKey === "checkout.v2")?.data.references).toHaveLength(2);
  });
});

// ================================================================ idempotency & leases

describe("idempotency", () => {
  it("returns the same scan for a repeated idempotency key", async () => {
    const first = await startScan("click-123456");
    const second = await startScan("click-123456");
    expect(second).toEqual({ scanId: first.scanId, created: false });
    expect(await store.query(orgCollection(ORG, "scans"))).toHaveLength(1);
    expect(queue.jobs).toHaveLength(1);
  });

  it("refuses a second scan of a branch while one is active", async () => {
    await startScan();
    await expect(startScan()).rejects.toMatchObject({ code: "conflict" });
  });

  it("ignores duplicate and stale job deliveries", async () => {
    const { scanId } = await startScan();
    const duplicate = { ...queue.jobs[0]!.job };
    await drain();
    const before = await scanDoc(scanId);
    const findings = (await store.query(orgCollection(ORG, "findings"))).length;
    expect(await worker().step(duplicate)).toMatchObject({
      outcome: "skipped",
      reason: "terminal",
    });
    expect(await scanDoc(scanId)).toEqual(before);
    expect(await store.query(orgCollection(ORG, "findings"))).toHaveLength(findings);
  });

  it("skips jobs whose stage or attempt no longer match", async () => {
    const { scanId } = await startScan();
    const job = queue.jobs.shift()!.job;
    await new ScanRunner(worker(), queue).runStep(job); // → detecting_flags
    const stale: ScanJob = { ...job, stage: "fetching_repository" };
    expect(await worker().step(stale)).toMatchObject({
      outcome: "skipped",
      reason: "stale-stage:detecting_flags",
    });
    expect(await worker().step({ ...job, stage: "detecting_flags", attempt: 5 })).toMatchObject({
      outcome: "skipped",
      reason: "stale-attempt:0",
    });
    expect((await scanDoc(scanId)).currentStage).toBe("detecting_flags");
  });
});

describe("leases", () => {
  it("prevents two workers processing a scan concurrently, and allows takeover after expiry", async () => {
    const { scanId } = await startScan();
    const job = queue.jobs.shift()!.job;
    // w1 holds the lease mid-step (as it would while processing), then "crashes".
    await store.runTransaction(async (tx) => {
      tx.update(services.repos.scans.ref(ORG, scanId), {
        lease: { owner: "w1", expiresAt: new Date(clock.getTime() + 60_000) },
      });
    });
    expect(await worker("w2").step(job)).toMatchObject({ outcome: "skipped", reason: "leased" });
    advance(61_000);
    expect((await worker("w2").step(job)).outcome).toBe("advanced");
  });
});

// ================================================================ cancellation

describe("cancellation", () => {
  it("cancels a queued scan immediately; its job then does nothing", async () => {
    const { scanId } = await startScan();
    expect(await services.scans.cancel(actors.maintainer, ORG, scanId)).toEqual({
      state: "cancelled",
    });
    await drain();
    expect(await scanDoc(scanId)).toMatchObject({
      currentStage: "cancelled",
      status: "cancelled",
      cancelRequestedBy: "maint",
    });
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);
    expect(audit).toContain("scan.cancelled");
  });

  it("stops a running scan at the next step boundary", async () => {
    const { scanId } = await startScan();
    const runner = new ScanRunner(worker(), queue);
    await queue.drain((j) => runner.runStep(j), 2);
    expect(await services.scans.cancel(actors.maintainer, ORG, scanId)).toEqual({
      state: "cancelling",
    });
    const outcomes: string[] = [];
    await queue.drain(async (j) => outcomes.push((await runner.runStep(j)).outcome));
    expect(outcomes).toEqual(["cancelled"]);
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({ currentStage: "cancelled", filesScanned: 2 });
    expect(scan.completedAt).toBeInstanceOf(Date);
  });

  it("rejects cancelling finished scans and cancellation by viewers", async () => {
    const { scanId } = await startScan();
    await expect(services.scans.cancel(actors.viewer, ORG, scanId)).rejects.toMatchObject({
      code: "permission-denied",
    });
    await drain();
    await expect(services.scans.cancel(actors.maintainer, ORG, scanId)).rejects.toMatchObject({
      code: "conflict",
    });
  });
});

// ================================================================ failures

describe("failure handling", () => {
  it("fails after exhausting retries of a critical stage", async () => {
    source = {
      listFiles: async () => {
        throw new ProviderRateLimitError(null);
      },
      readFile: async () => null,
    };
    const { scanId } = await startScan();
    const outcomes: string[] = [];
    const runner = new ScanRunner(worker(), queue);
    await queue.drain(async (j) => outcomes.push((await runner.runStep(j)).outcome));
    expect(outcomes).toEqual(["retry_scheduled", "retry_scheduled", "failed"]);
    expect(queue.history.filter((h) => h.delayMs > 0).map((h) => h.delayMs)).toEqual([
      1_000, 2_000,
    ]);
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({ currentStage: "failed", status: "failed" });
    expect(scan.errors).toHaveLength(3);
    expect(
      (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action),
    ).toContain("scan.failed");
  });

  it("fails immediately on non-retryable errors", async () => {
    const { scanId } = await startScan();
    const outcomes: string[] = [];
    const runner = new ScanRunner(
      worker("w1", {
        sources: {
          open: async () => {
            throw new StageError("SOURCE_UNAVAILABLE", "No source.");
          },
        },
      }),
      queue,
    );
    await queue.drain(async (j) => outcomes.push((await runner.runStep(j)).outcome));
    expect(outcomes).toEqual(["failed"]);
    expect((await scanDoc(scanId)).errors[0]).toMatchObject({
      code: "SOURCE_UNAVAILABLE",
      retryable: false,
    });
  });

  it("finishes partially when usage loading keeps failing", async () => {
    const { scanId } = await startScan();
    const runner = new ScanRunner(
      worker("w1", {
        usage: {
          load: async () => {
            throw new Error("Firestore unavailable");
          },
        },
      }),
      queue,
    );
    await queue.drain((j) => runner.runStep(j));
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({
      currentStage: "partially_completed",
      status: "partially_completed",
      degradedStages: ["loading_usage_logs"],
      progress: 100,
    });
    expect(scan.warnings.map((w) => w.code)).toContain("LOADING_USAGE_LOGS_FAILED");
    expect(scan.findingsGenerated).toBeGreaterThanOrEqual(0);
  });

  it("keeps deterministic findings when AI is enabled but unavailable", async () => {
    await services.settings.update(actors.admin, ORG, "ai", { enabled: true });
    const { scanId } = await startScan();
    await drain();
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({
      currentStage: "partially_completed",
      degradedStages: ["ai_enrichment"],
    });
    expect(scan.warnings.map((w) => w.code)).toContain("AI_UNAVAILABLE");
  });

  it("fails cleanly when the repository was archived after queueing", async () => {
    const { scanId } = await startScan();
    await services.repositories.archive(actors.admin, ORG, repositoryId);
    await drain();
    expect((await scanDoc(scanId)).errors[0]).toMatchObject({ code: "REPOSITORY_INACTIVE" });
  });
});

// ================================================================ manual retry & recovery

describe("manual retry and recovery", () => {
  it("retries a failed scan as a new linked scan, idempotently", async () => {
    source = {
      listFiles: async () => {
        throw new StageError("SOURCE_UNAVAILABLE", "No source.");
      },
      readFile: async () => null,
    };
    const { scanId } = await startScan();
    await drain();
    source = new InMemoryRepositorySource(FILES);
    const retried = await services.scans.retry(actors.maintainer, ORG, scanId);
    expect(retried.created).toBe(true);
    expect(await services.scans.retry(actors.maintainer, ORG, scanId)).toEqual({
      scanId: retried.scanId,
      created: false,
    });
    expect((await scanDoc(scanId)).retriedBy).toBe(retried.scanId);
    expect(await scanDoc(retried.scanId)).toMatchObject({ retryOf: scanId, trigger: "retry" });
    await drain();
    expect((await scanDoc(retried.scanId)).currentStage).toBe("completed");
    expect(
      (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action),
    ).toContain("scan.retried");
  });

  it("refuses to retry completed or active scans, and viewers can't retry", async () => {
    const { scanId } = await startScan();
    await expect(services.scans.retry(actors.maintainer, ORG, scanId)).rejects.toMatchObject({
      code: "conflict",
    });
    await drain();
    await expect(services.scans.retry(actors.maintainer, ORG, scanId)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(services.scans.retry(actors.viewer, ORG, scanId)).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("re-enqueues scans that stopped making progress", async () => {
    const { scanId } = await startScan();
    queue.jobs.length = 0; // the job was lost
    expect(await services.scans.recoverStaleScans(ORG, 5 * 60_000)).toEqual([]); // too recent
    advance(6 * 60_000);
    expect(await services.scans.recoverStaleScans(ORG, 5 * 60_000)).toEqual([scanId]);
    await drain();
    expect((await scanDoc(scanId)).currentStage).toBe("completed");
  });
});

// ================================================================ pure helpers

describe("stage model", () => {
  it("maps stages to coarse statuses and has no exits from terminal stages", () => {
    expect(statusForStage("created")).toBe("pending");
    expect(statusForStage("queued")).toBe("pending");
    expect(statusForStage("computing_metrics")).toBe("running");
    expect(statusForStage("partially_completed")).toBe("partially_completed");
    for (const t of ["completed", "failed", "cancelled", "partially_completed"] as const)
      expect(SCAN_STAGE_TRANSITIONS[t]).toEqual([]);
  });

  it("allows cancellation or failure from every non-terminal stage", () => {
    for (const s of [
      "created",
      "queued",
      "fetching_repository",
      "detecting_flags",
      "loading_usage_logs",
      "computing_metrics",
      "ai_enrichment",
      "generating_findings",
    ] as const) {
      expect(SCAN_STAGE_TRANSITIONS[s]).toEqual(expect.arrayContaining(["cancelled", "failed"]));
    }
  });

  it("reports monotonically increasing progress across stages", () => {
    const order: WorkStage[] = [
      "fetching_repository",
      "detecting_flags",
      "loading_usage_logs",
      "computing_metrics",
      "ai_enrichment",
      "generating_findings",
    ];
    const points = order.flatMap((s) => [progressFor(s, 0), progressFor(s, 1)]);
    for (let i = 1; i < points.length; i++)
      expect(points[i]!).toBeGreaterThanOrEqual(points[i - 1]!);
    expect(progressFor("completed")).toBe(100);
    expect(progressFor("detecting_flags", 2)).toBe(60);
  });

  it("keeps per-flag state server-side under the scan", () => {
    expect(flagStatesCollection(ORG, "s1").path).toBe(`organizations/${ORG}/scans/s1/flagStates`);
    expect(flagIdForKey("checkout.v2")).toMatch(/^checkout-v2-/);
  });
});

// ================================================================ AI enrichment (advisory, with deterministic fallback)

describe("AI enrichment", () => {
  function aiWorker(provider: FakeAiProvider, aiBatchSize = 4) {
    const service = new AiAnalysisService({
      provider,
      config: { timeoutMs: 50, maxAttempts: 2, baseDelayMs: 1 },
      sleep: async () => {},
      now,
    });
    return new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: { ...ports, ai: settingsAiEnricher(store, service) },
      logger,
      config: { batchSize: 2, leaseMs: 60_000, retryBaseMs: 1_000, aiBatchSize },
      now,
    });
  }
  const runWith = (provider: FakeAiProvider, aiBatchSize?: number) =>
    drain(new ScanRunner(aiWorker(provider, aiBatchSize), queue));
  /** Per-flag requests (the repository summary is a separate request). */
  const flagRequests = (provider: FakeAiProvider) => provider.requests.filter((r) => r.system === SYSTEM_PROMPT);
  const findingFor = async (key: string) =>
    (await store.query(orgCollection(ORG, "findings"))).find((f) => f.data.flagKey === key)!.data;

  beforeEach(async () => {
    await services.flags.recordObservations(ORG, [
      { key: "legacy.gone", repositoryId, branch: "main", source: "scan" },
      { key: "legacy.two", repositoryId, branch: "main", source: "scan" },
    ]);
    await seedUsage("checkout.v2", 500, 250, 1); // usage exists, so the two missing flags are Unused (finding-worthy)
    await services.settings.update(actors.admin, ORG, "ai", { enabled: true });
  });

  it("stores advisory AI analysis with provider metadata without changing deterministic results", async () => {
    // The model disagrees and claims the flag is active: recorded, never applied.
    const provider = new FakeAiProvider([
      validReply({
        classification: "active",
        recommendedAction: "keep",
        riskLevel: "high",
        requiresManualReview: false,
      }),
    ]);
    const { scanId } = await startScan();
    await runWith(provider);

    expect(await scanDoc(scanId)).toMatchObject({ currentStage: "completed", degradedStages: [] });
    const f = await findingFor("legacy.gone");
    expect(f).toMatchObject({
      healthClassification: "unused",
      type: "unused_flag",
      status: "open",
    });
    expect(f.aiAnalysis).toMatchObject({
      status: "succeeded",
      classification: "active",
      agreesWithDeterministic: false,
      provider: "fake",
      model: "fake-model-1",
      promptVersion: AI_PROMPT_VERSION,
      attempts: 1,
      analyzedAt: clock,
    });
    expect(f.aiAnalysis!.advisories.join(" ")).toMatch(
      /deterministic classification "unused" stands/,
    );
    expect(f.aiSummary).toMatch(/No production evaluations/);
    expect(f.risk).not.toBe("high");
    expect(f.cleanupDecision).toBeNull(); // AI never approves
    expect(await store.query(orgCollection(ORG, "pullRequests"))).toEqual([]); // nor opens PRs

    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).find(
      (a) => a.data.action === "ai.analysis_completed",
    )!.data;
    const eligible = (await scanDoc(scanId)).findingsGenerated;
    expect(eligible).toBeGreaterThanOrEqual(2);
    expect(audit).toMatchObject({
      actorUserId: "system:scan-worker",
      metadata: { provider: "fake", succeeded: eligible, failed: 0, skipped: 0 },
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/reasoning|No production/);
  });

  it("analyses in resumable batches and never pays twice for a flag", async () => {
    const provider = new FakeAiProvider([validReply()]);
    const { scanId } = await startScan();
    await runWith(provider, 1);
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({ currentStage: "completed" });
    expect(flagRequests(provider)).toHaveLength(scan.findingsGenerated); // one call per finding-worthy flag, despite one step per flag
    const analysed = (await store.query(flagStatesCollection(ORG, scanId)))
      .filter((s) => s.data.aiAnalysis)
      .map((s) => s.data.flagKey);
    expect(analysed).toEqual(expect.arrayContaining(["legacy.gone", "legacy.two"]));
    expect(new Set(analysed).size).toBe(analysed.length);
    const aiBatches = (await scanDoc(scanId)).checkpoint;
    expect(aiBatches).toBeNull(); // cleared after the stage finished
  });

  it("falls back to deterministic findings when every AI call fails, without failing the scan", async () => {
    const provider = new FakeAiProvider([
      new AiError("provider_error", "The AI provider returned HTTP 500.", {
        retryable: true,
        status: 500,
      }),
    ]);
    const { scanId } = await startScan();
    await runWith(provider);

    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({
      currentStage: "partially_completed",
      status: "partially_completed",
      degradedStages: ["ai_enrichment"],
    });
    const n = scan.findingsGenerated;
    expect(scan.warnings.find((w) => w.code === "AI_FAILED")?.message).toBe(
      `AI analysis failed for ${n} of ${n} flag(s) (provider_error); deterministic findings were kept.`,
    );
    const f = await findingFor("legacy.gone");
    expect(f).toMatchObject({
      healthClassification: "unused",
      aiSummary: null,
      aiAnalysis: { status: "failed", error: { kind: "provider_error" }, attempts: 2 },
    });
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it("completes normally when only some AI calls fail (malformed JSON, timeout)", async () => {
    const provider = new FakeAiProvider([validReply(), "{ not json", "hang"]);
    const { scanId } = await startScan();
    await runWith(provider);
    const scan = await scanDoc(scanId);
    expect(scan).toMatchObject({ currentStage: "completed", degradedStages: [] });
    expect(scan.warnings.map((w) => w.code)).toContain("AI_PARTIAL_FAILURE");
    const kinds = new Set(
      (await store.query(orgCollection(ORG, "findings"))).map((f) => f.data.aiAnalysis?.status),
    );
    expect([...kinds].sort()).toEqual(["failed", "succeeded"]);
  });

  it("respects the per-scan AI budget", async () => {
    await services.settings.update(actors.admin, ORG, "ai", { maxFlagsPerScan: 1 });
    const provider = new FakeAiProvider([validReply()]);
    const { scanId } = await startScan();
    await runWith(provider);
    expect(flagRequests(provider)).toHaveLength(1);
    const scan = await scanDoc(scanId);
    expect(scan.warnings.find((w) => w.code === "AI_BUDGET_LIMIT")?.message).toBe(
      `${scan.findingsGenerated - 1} flag(s) exceeded the per-scan AI limit (1) and use deterministic explanations only.`,
    );
  });

  it("treats a missing API key as unavailable and keeps deterministic findings", async () => {
    const provider = new FakeAiProvider([validReply()], false);
    const { scanId } = await startScan();
    await runWith(provider);
    const scan = await scanDoc(scanId);
    expect(scan.warnings.find((w) => w.code === "AI_UNAVAILABLE")?.message).toMatch(
      /set AI_PROVIDER_API_KEY in the server environment/,
    );
    expect(provider.callCount).toBe(0);
    expect((await findingFor("legacy.gone")).aiAnalysis).toBeNull();
  });

  it("sends no code snippets while the organization redacts code (the default)", async () => {
    const provider = new FakeAiProvider([validReply()]);
    await startScan();
    await runWith(provider);
    for (const r of flagRequests(provider)) expect(JSON.parse(r.user).codeSnippets).toEqual([]);
    // The repository summary never carries code.
    for (const r of provider.requests.filter((q) => q.system !== SYSTEM_PROMPT)) expect(r.user).not.toMatch(/codeSnippets|snippet/);
  });
});
