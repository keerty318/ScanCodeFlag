import { fnv1a } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore, type Snapshot } from "@/domain/data/store";
import {
  isTerminalStage,
  startScanInputSchema,
  type Scan,
  type ScanStatus,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { progressFor } from "@/domain/scans/progress";
import type { ScanJob, ScanQueue } from "@/domain/scans/queue";
import { authorize, notFound, parseInput, type Actor } from "@/domain/services/access";

const RETRYABLE_STAGES = new Set(["failed", "cancelled", "partially_completed"]);

function newCorrelationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `scn_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Deterministic id from an idempotency key: repeated submissions map to one scan. */
function idempotentScanId(organizationId: string, key: string): string {
  return `scan-${fnv1a(`${organizationId}:${key}`)}${fnv1a(`${key}:${organizationId}`)}`;
}

export interface StartedScan {
  scanId: string;
  /** False when an identical request already created this scan. */
  created: boolean;
}

/**
 * User-facing scan operations. Processing happens asynchronously in
 * ScanWorker steps delivered by a ScanQueue; this service only creates,
 * queues, cancels and retries scans.
 */
export class ScanService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly queue: ScanQueue,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private jobFor(organizationId: string, scanId: string, scan: Pick<Scan, "correlationId" | "attempt">, stage: ScanJob["stage"] = "fetching_repository"): ScanJob {
    return { organizationId, scanId, stage, attempt: scan.attempt, correlationId: scan.correlationId };
  }

  private async activeScan(organizationId: string, repositoryId: string, branch: string): Promise<Snapshot<Scan> | null> {
    for (const status of ["running", "pending"] as ScanStatus[]) {
      const page = await this.repos.scans.listFiltered(organizationId, { repositoryId, branch, status }, { limit: 1 });
      if (page.items[0]) return page.items[0];
    }
    return null;
  }

  async start(actor: Actor, organizationId: string, input: unknown, trigger: Scan["trigger"] = "manual", retryOf: string | null = null): Promise<StartedScan> {
    const data = parseInput(startScanInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "scans.run");
    const repo = (await this.repos.repositories.get(organizationId, data.repositoryId)) ?? notFound("Repository");
    if (repo.data.status !== "active") throw new ServiceError("conflict", "Only active repositories can be scanned.");
    const branch = data.branch ?? repo.data.defaultBranch;
    if (branch !== repo.data.defaultBranch && !repo.data.trackedBranches.includes(branch)) {
      throw new ServiceError("invalid-argument", `Branch "${branch}" is not tracked for this repository.`);
    }

    const scanId = data.idempotencyKey ? idempotentScanId(organizationId, data.idempotencyKey) : this.repos.scans.newId(organizationId);
    if (data.idempotencyKey && (await this.repos.scans.get(organizationId, scanId))) return { scanId, created: false };

    const active = await this.activeScan(organizationId, data.repositoryId, branch);
    if (active) throw new ServiceError("conflict", `A scan of ${branch} is already in progress.`);

    const correlationId = newCorrelationId();
    const created = await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "scans.run", tx);
      if (await this.repos.scans.get(organizationId, scanId, tx)) return false;
      const doc: Record<keyof Scan, unknown> = {
        organizationId,
        repositoryId: data.repositoryId,
        repositoryFullName: repo.data.fullName,
        branch,
        commitSha: null,
        sdkDependencies: [],
        repositoryActivity: null,
        dynamicReferenceFiles: [],
        codeAnalysis: null,
        report: null,
        aiSummary: null,
        coverage: null,
        trigger,
        requestedBy: actor.uid,
        correlationId,
        currentStage: "created",
        status: "pending",
        progress: progressFor("created"),
        totalFiles: null,
        filesScanned: 0,
        flagsDetected: 0,
        findingsGenerated: 0,
        warnings: [],
        errors: [],
        startedAt: null,
        completedAt: null,
        durationMs: null,
        attempt: 0,
        maxAttempts: 3,
        retryOf,
        retriedBy: null,
        degradedStages: [],
        summary: null,
        cancelRequested: false,
        cancelRequestedBy: null,
        lease: null,
        checkpoint: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      tx.create(this.repos.scans.ref(organizationId, scanId), doc as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: retryOf ? "scan.retried" : "scan.requested",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "scan", id: scanId },
        metadata: { repositoryId: data.repositoryId, branch, correlationId, retryOf },
      });
      return true;
    });
    if (!created) return { scanId, created: false };
    await this.queueScan(organizationId, scanId);
    return { scanId, created: true };
  }

  /** created → queued, then hands the first step to the queue. */
  private async queueScan(organizationId: string, scanId: string): Promise<void> {
    const scan = await this.store.runTransaction(async (tx) => {
      const snap = (await this.repos.scans.get(organizationId, scanId, tx)) ?? notFound("Scan");
      if (snap.data.currentStage !== "created") return snap.data;
      tx.update(this.repos.scans.ref(organizationId, scanId), {
        currentStage: "queued",
        status: "pending",
        progress: progressFor("queued"),
        updatedAt: serverTimestamp(),
      });
      return { ...snap.data, currentStage: "queued" as const };
    });
    if (scan.currentStage === "queued") await this.queue.enqueue(this.jobFor(organizationId, scanId, scan));
  }

  /**
   * Cancels a scan. Not-yet-started scans are cancelled immediately; running
   * scans get `cancelRequested` and stop at the next step boundary.
   */
  async cancel(actor: Actor, organizationId: string, scanId: string): Promise<{ state: "cancelled" | "cancelling" }> {
    return this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "scans.run", tx);
      const scan = (await this.repos.scans.get(organizationId, scanId, tx)) ?? notFound("Scan");
      if (isTerminalStage(scan.data.currentStage)) throw new ServiceError("conflict", "This scan has already finished.");
      const audit = () =>
        stageAuditLog(this.store, tx, {
          organizationId,
          action: "scan.cancelled",
          actorUid: actor.uid,
          actorEmail: actor.email,
          target: { type: "scan", id: scanId },
          metadata: { stage: scan.data.currentStage, correlationId: scan.data.correlationId },
        });
      const notStarted = (scan.data.currentStage === "created" || scan.data.currentStage === "queued") && !scan.data.lease;
      if (notStarted) {
        tx.update(this.repos.scans.ref(organizationId, scanId), {
          currentStage: "cancelled",
          status: "cancelled",
          cancelRequested: true,
          cancelRequestedBy: actor.uid,
          completedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        audit();
        return { state: "cancelled" as const };
      }
      if (scan.data.cancelRequested) return { state: "cancelling" as const };
      tx.update(this.repos.scans.ref(organizationId, scanId), {
        cancelRequested: true,
        cancelRequestedBy: actor.uid,
        updatedAt: serverTimestamp(),
      });
      audit();
      return { state: "cancelling" as const };
    });
  }

  /**
   * Retries a failed, cancelled or partially completed scan as a new scan
   * linked by retryOf/retriedBy. Repeated retries return the same new scan.
   */
  async retry(actor: Actor, organizationId: string, scanId: string): Promise<StartedScan> {
    await authorize(this.repos.members, organizationId, actor, "scans.run");
    const scan = (await this.repos.scans.get(organizationId, scanId)) ?? notFound("Scan");
    if (!RETRYABLE_STAGES.has(scan.data.currentStage)) {
      throw new ServiceError("conflict", "Only failed, cancelled or partially completed scans can be retried.");
    }
    if (scan.data.retriedBy) return { scanId: scan.data.retriedBy, created: false };
    const started = await this.start(
      actor,
      organizationId,
      { repositoryId: scan.data.repositoryId, branch: scan.data.branch, idempotencyKey: `retry_${scanId}` },
      "retry",
      scanId,
    );
    await this.store.runTransaction(async (tx) => {
      const original = await this.repos.scans.get(organizationId, scanId, tx);
      if (original && !original.data.retriedBy) {
        tx.update(this.repos.scans.ref(organizationId, scanId), { retriedBy: started.scanId, updatedAt: serverTimestamp() });
      }
    });
    return started;
  }

  /**
   * Re-enqueues scans that stopped making progress (worker crashed, job lost):
   * non-terminal, no live lease, untouched for `staleAfterMs`. Safe to call
   * often; duplicate jobs are ignored by the worker.
   */
  async recoverStaleScans(organizationId: string, staleAfterMs = 5 * 60 * 1000): Promise<string[]> {
    const now = this.now().getTime();
    const recovered: string[] = [];
    for (const status of ["running", "pending"] as ScanStatus[]) {
      const page = await this.repos.scans.listFiltered(organizationId, { status }, { limit: 50 });
      for (const { id, data } of page.items) {
        const leaseAlive = data.lease && data.lease.expiresAt.getTime() > now;
        if (leaseAlive || now - data.updatedAt.getTime() < staleAfterMs) continue;
        if (data.currentStage === "created") {
          await this.queueScan(organizationId, id);
        } else {
          const stage = data.currentStage === "queued" ? "fetching_repository" : data.currentStage;
          if (isTerminalStage(stage)) continue;
          await this.queue.enqueue(this.jobFor(organizationId, id, data, stage as ScanJob["stage"]));
        }
        recovered.push(id);
      }
    }
    return recovered;
  }
}
