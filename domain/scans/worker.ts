import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import {
  MAX_SCAN_MESSAGES,
  WORK_STAGES,
  isTerminalStage,
  statusForStage,
  type Scan,
  type ScanStage,
  type WorkStage,
} from "@/domain/models";
import type { StructuredLogger } from "@/domain/scans/logger";
import { DEFAULT_PIPELINE_CONFIG, StageError, type ScanPipelineConfig, type ScanPipelinePorts } from "@/domain/scans/ports";
import { progressFor } from "@/domain/scans/progress";
import type { ScanJob } from "@/domain/scans/queue";
import { NON_CRITICAL_STAGES, runStage, type StageMessage, type StageOutcome } from "@/domain/scans/stages";
import type { FindingService } from "@/domain/services/finding-service";
import type { FlagService } from "@/domain/services/flag-service";

export type StepOutcome = "skipped" | "continued" | "advanced" | "finished" | "retry_scheduled" | "failed" | "cancelled";

export interface StepResult {
  outcome: StepOutcome;
  reason?: string;
  /** Job to enqueue next (the runner enqueues it). */
  next?: { job: ScanJob; delayMs: number };
}

export interface ScanWorkerDeps {
  store: DataStore;
  repos: Repositories;
  flags: FlagService;
  findings: FindingService;
  ports: ScanPipelinePorts;
  logger: StructuredLogger;
  config?: Partial<ScanPipelineConfig>;
  now?: () => Date;
  /** Unique per process; identifies the lease owner. */
  workerId?: string;
}

const SYSTEM_ACTOR = "system:scan-worker";

function nextStage(stage: WorkStage): WorkStage | null {
  const i = WORK_STAGES.indexOf(stage);
  return i < WORK_STAGES.length - 1 ? WORK_STAGES[i + 1]! : null;
}

function appendMessages<T>(existing: T[], added: T[]): T[] {
  return [...existing, ...added].slice(-MAX_SCAN_MESSAGES);
}

/**
 * Executes one step of a scan. Steps are idempotent and safe under
 * at-least-once delivery:
 *   - a job runs only if the scan is at the job's stage and attempt;
 *   - an exclusive lease prevents two workers processing the same scan;
 *   - stage outputs use deterministic ids / arrayUnion, so re-running is harmless.
 */
export class ScanWorker {
  private readonly config: ScanPipelineConfig;
  private readonly now: () => Date;
  readonly workerId: string;

  constructor(private readonly deps: ScanWorkerDeps) {
    this.config = { ...DEFAULT_PIPELINE_CONFIG, ...deps.config };
    this.now = deps.now ?? (() => new Date());
    this.workerId = deps.workerId ?? `worker-${Math.random().toString(36).slice(2, 10)}`;
  }

  private log(job: ScanJob, severity: "INFO" | "WARNING" | "ERROR", message: string, fields: Record<string, unknown> = {}) {
    this.deps.logger.log({
      severity,
      message,
      correlationId: job.correlationId,
      organizationId: job.organizationId,
      scanId: job.scanId,
      stage: job.stage,
      attempt: job.attempt,
      workerId: this.workerId,
      ...fields,
    });
  }

  private ref(job: ScanJob) {
    return this.deps.repos.scans.ref(job.organizationId, job.scanId);
  }

  async step(job: ScanJob): Promise<StepResult> {
    const claim = await this.claim(job);
    if (claim.kind === "skip") {
      this.log(job, "INFO", "Scan step skipped", { reason: claim.reason });
      return { outcome: "skipped", reason: claim.reason };
    }
    if (claim.kind === "cancelled") {
      this.log(job, "INFO", "Scan cancelled");
      return { outcome: "cancelled" };
    }

    const scan = claim.scan;
    const cursor = scan.checkpoint?.stage === job.stage ? scan.checkpoint.cursor : 0;
    const started = Date.now();
    this.log(job, "INFO", "Scan step started", { cursor });

    let outcome: StageOutcome;
    try {
      outcome = await runStage(job.stage, { ...this.deps, config: this.config }, { organizationId: job.organizationId, scanId: job.scanId, scan, now: this.now() }, cursor);
    } catch (error) {
      return this.handleFailure(job, scan, error);
    }
    const result = await this.commit(job, scan, outcome);
    this.log(job, "INFO", "Scan step finished", { outcome: result.outcome, durationMs: Date.now() - started });
    return result;
  }

  // ---------------------------------------------------------------- claim

  private async claim(job: ScanJob): Promise<{ kind: "skip"; reason: string } | { kind: "cancelled" } | { kind: "ok"; scan: Scan }> {
    const now = this.now();
    return this.deps.store.runTransaction(async (tx) => {
      const snap = await this.deps.repos.scans.get(job.organizationId, job.scanId, tx);
      if (!snap) return { kind: "skip" as const, reason: "missing" };
      const scan = snap.data;
      if (isTerminalStage(scan.currentStage)) return { kind: "skip" as const, reason: "terminal" };
      const atStage = scan.currentStage === job.stage || (scan.currentStage === "queued" && job.stage === "fetching_repository");
      if (!atStage) return { kind: "skip" as const, reason: `stale-stage:${scan.currentStage}` };
      if (scan.attempt !== job.attempt) return { kind: "skip" as const, reason: `stale-attempt:${scan.attempt}` };
      if (scan.lease && scan.lease.expiresAt.getTime() > now.getTime() && scan.lease.owner !== this.workerId) {
        return { kind: "skip" as const, reason: "leased" };
      }
      if (scan.cancelRequested) {
        tx.update(this.ref(job), {
          currentStage: "cancelled",
          status: "cancelled",
          lease: null,
          completedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return { kind: "cancelled" as const };
      }
      tx.update(this.ref(job), {
        currentStage: job.stage,
        status: "running",
        startedAt: scan.startedAt ?? serverTimestamp(),
        lease: { owner: this.workerId, expiresAt: new Date(now.getTime() + this.config.leaseMs) },
        progress: Math.max(scan.progress, progressFor(job.stage, 0)),
        updatedAt: serverTimestamp(),
      });
      return { kind: "ok" as const, scan: { ...scan, currentStage: job.stage } };
    });
  }

  // ---------------------------------------------------------------- commit

  private async commit(job: ScanJob, scan: Scan, outcome: StageOutcome): Promise<StepResult> {
    const now = this.now();
    const warnings = outcome.warnings.map((w: StageMessage) => ({ ...w, stage: job.stage, at: now }));

    return this.deps.store.runTransaction(async (tx) => {
      const current = (await this.deps.repos.scans.get(job.organizationId, job.scanId, tx))?.data;
      // Lost the lease (expired and taken over) or the scan moved on: don't overwrite.
      if (!current || current.lease?.owner !== this.workerId || current.currentStage !== job.stage) {
        return { outcome: "skipped" as const, reason: "lease-lost" };
      }
      const base = {
        ...outcome.patch,
        warnings: appendMessages(current.warnings, warnings),
        attempt: 0,
        lease: null,
        updatedAt: serverTimestamp(),
      };

      if (outcome.kind === "continue") {
        tx.update(this.ref(job), {
          ...base,
          attempt: current.attempt, // same stage continues on the same attempt
          checkpoint: { stage: job.stage, cursor: outcome.cursor, batches: (current.checkpoint?.batches ?? 0) + 1 },
          progress: progressFor(job.stage, outcome.fraction),
        });
        return { outcome: "continued" as const, next: { job: { ...job }, delayMs: 0 } };
      }

      const degradedStages = outcome.degraded ? [...new Set([...current.degradedStages, job.stage])] : current.degradedStages;
      const following = nextStage(job.stage);
      if (following) {
        tx.update(this.ref(job), {
          ...base,
          degradedStages,
          currentStage: following,
          status: statusForStage(following),
          checkpoint: null,
          progress: progressFor(following, 0),
        });
        return { outcome: "advanced" as const, next: { job: { ...job, stage: following, attempt: 0 }, delayMs: 0 } };
      }

      const terminal: ScanStage = degradedStages.length ? "partially_completed" : "completed";
      tx.update(this.ref(job), {
        ...base,
        degradedStages,
        currentStage: terminal,
        status: statusForStage(terminal),
        checkpoint: null,
        progress: 100,
        completedAt: serverTimestamp(),
        durationMs: current.startedAt ? Math.max(0, now.getTime() - current.startedAt.getTime()) : null,
      });
      stageAuditLog(this.deps.store, tx, {
        organizationId: job.organizationId,
        action: "scan.completed",
        actorUid: SYSTEM_ACTOR,
        target: { type: "scan", id: job.scanId },
        metadata: { result: terminal, findings: outcome.patch.findingsGenerated ?? current.findingsGenerated, correlationId: job.correlationId },
      });
      return { outcome: "finished" as const };
    });
  }

  // ---------------------------------------------------------------- failures

  private async handleFailure(job: ScanJob, scan: Scan, error: unknown): Promise<StepResult> {
    const stageError =
      error instanceof StageError
        ? error
        : new StageError("UNEXPECTED_ERROR", "An unexpected error occurred while scanning.", { retryable: true });
    this.log(job, "ERROR", "Scan step failed", {
      code: stageError.code,
      retryable: stageError.options.retryable,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
    const now = this.now();
    const entry = { code: stageError.code, message: stageError.message, stage: job.stage, retryable: stageError.options.retryable, at: now };
    const canRetry = stageError.options.retryable && scan.attempt + 1 < scan.maxAttempts;

    // Non-critical stages degrade instead of failing (once retries are exhausted).
    if (!canRetry && NON_CRITICAL_STAGES.includes(job.stage)) {
      return this.commit(job, scan, {
        kind: "done",
        patch: {},
        degraded: true,
        warnings: [{ code: `${job.stage.toUpperCase()}_FAILED`, message: `${stageError.message} The scan continued without this stage.` }],
      });
    }

    return this.deps.store.runTransaction(async (tx) => {
      const current = (await this.deps.repos.scans.get(job.organizationId, job.scanId, tx))?.data;
      if (!current || current.lease?.owner !== this.workerId) return { outcome: "skipped" as const, reason: "lease-lost" };

      if (canRetry) {
        const attempt = current.attempt + 1;
        const delayMs = Math.min(this.config.retryBaseMs * 2 ** (attempt - 1), 5 * 60 * 1000);
        tx.update(this.ref(job), {
          attempt,
          errors: [...current.errors, entry].slice(-MAX_SCAN_MESSAGES),
          lease: null,
          updatedAt: serverTimestamp(),
        });
        return { outcome: "retry_scheduled" as const, next: { job: { ...job, attempt }, delayMs } };
      }

      tx.update(this.ref(job), {
        currentStage: "failed",
        status: "failed",
        errors: [...current.errors, entry].slice(-MAX_SCAN_MESSAGES),
        lease: null,
        completedAt: serverTimestamp(),
        durationMs: current.startedAt ? Math.max(0, now.getTime() - current.startedAt.getTime()) : null,
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.deps.store, tx, {
        organizationId: job.organizationId,
        action: "scan.failed",
        actorUid: SYSTEM_ACTOR,
        target: { type: "scan", id: job.scanId },
        metadata: { stage: job.stage, code: stageError.code, correlationId: job.correlationId },
      });
      return { outcome: "failed" as const };
    });
  }
}

/** Runs a step and enqueues whatever comes next. Used by every queue driver. */
export class ScanRunner {
  constructor(
    readonly worker: ScanWorker,
    private readonly queue: { enqueue(job: ScanJob, options?: { delayMs?: number }): Promise<void> },
  ) {}

  async runStep(job: ScanJob): Promise<StepResult> {
    const result = await this.worker.step(job);
    if (result.next) await this.queue.enqueue(result.next.job, { delayMs: result.next.delayMs });
    return result;
  }
}
