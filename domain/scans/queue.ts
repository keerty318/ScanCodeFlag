import { z } from "zod";
import { WORK_STAGES } from "@/domain/models/scan";

/**
 * Queue contract for scan steps. A job asks a worker to run one step of one
 * stage. Delivery is at-least-once: workers must treat duplicates and stale
 * jobs (wrong stage or attempt) as no-ops, which ScanWorker does.
 *
 * Implementations:
 *   - InMemoryScanQueue (tests; deterministic draining)
 *   - lib/scans/after-response-queue.ts (Next.js `after()`; local/self-hosted)
 *   - lib/scans/cloud-tasks-queue.ts (Google Cloud Tasks → /api/internal/scans/worker)
 */
export const scanJobSchema = z.object({
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  scanId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  stage: z.enum(WORK_STAGES),
  /** Must equal scan.attempt; a mismatch means the job is stale. */
  attempt: z.number().int().min(0),
  correlationId: z.string().min(8).max(64),
});
export type ScanJob = z.infer<typeof scanJobSchema>;

export interface EnqueueOptions {
  delayMs?: number;
}

export interface ScanQueue {
  enqueue(job: ScanJob, options?: EnqueueOptions): Promise<void>;
}

/** Test queue: records jobs; `drain` runs them through a handler in FIFO order. */
export class InMemoryScanQueue implements ScanQueue {
  readonly jobs: { job: ScanJob; delayMs: number }[] = [];
  readonly history: { job: ScanJob; delayMs: number }[] = [];

  async enqueue(job: ScanJob, options: EnqueueOptions = {}) {
    const entry = { job, delayMs: options.delayMs ?? 0 };
    this.jobs.push(entry);
    this.history.push(entry);
  }

  /** Runs queued jobs (including ones enqueued while draining) up to `maxSteps`. */
  async drain(handler: (job: ScanJob) => Promise<unknown>, maxSteps = 500): Promise<number> {
    let steps = 0;
    while (this.jobs.length && steps < maxSteps) {
      const { job } = this.jobs.shift()!;
      await handler(job);
      steps++;
    }
    return steps;
  }
}
