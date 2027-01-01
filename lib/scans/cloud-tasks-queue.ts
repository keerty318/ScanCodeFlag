import type { EnqueueOptions, ScanJob, ScanQueue } from "@/domain/scans/queue";

/**
 * Google Cloud Tasks driver. Each job becomes an HTTP task targeting the
 * worker endpoint; Cloud Tasks provides durable, at-least-once delivery and
 * rate limiting. Task names are derived from (scan, stage, attempt, cursor
 * time) so accidental double enqueues are de-duplicated by Cloud Tasks.
 */
export interface CloudTasksConfig {
  projectId: string;
  location: string;
  queue: string;
  workerUrl: string;
  workerSecret: string;
  /** Returns an OAuth2 access token for the Cloud Tasks API. */
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class CloudTasksQueueError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CloudTasksQueueError";
  }
}

export function taskName(config: Pick<CloudTasksConfig, "projectId" | "location" | "queue">, job: ScanJob, uniqueness: string) {
  const id = `${job.scanId}-${job.stage}-${job.attempt}-${uniqueness}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 500);
  return `projects/${config.projectId}/locations/${config.location}/queues/${config.queue}/tasks/${id}`;
}

export class CloudTasksQueue implements ScanQueue {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly config: CloudTasksConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? (() => new Date());
  }

  async enqueue(job: ScanJob, options: EnqueueOptions = {}): Promise<void> {
    const { projectId, location, queue } = this.config;
    const scheduleTime = new Date(this.now().getTime() + (options.delayMs ?? 0));
    const body = {
      task: {
        // Unique per enqueue; same-stage continuation batches get distinct names via time.
        name: taskName(this.config, job, String(scheduleTime.getTime())),
        scheduleTime: scheduleTime.toISOString(),
        httpRequest: {
          httpMethod: "POST",
          url: this.config.workerUrl,
          headers: { "Content-Type": "application/json", "X-Scan-Worker-Secret": this.config.workerSecret },
          body: Buffer.from(JSON.stringify(job)).toString("base64"),
        },
      },
    };
    const response = await this.fetchImpl(
      `https://cloudtasks.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/queues/${encodeURIComponent(queue)}/tasks`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.config.getAccessToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    // 409 = a task with this name already exists: the enqueue already happened.
    if (response.status === 409) return;
    if (!response.ok) throw new CloudTasksQueueError(`Cloud Tasks enqueue failed (${response.status})`, response.status);
  }
}
