// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { stageStates } from "@/components/scans/scan-progress";
import { scanSchema } from "@/domain/models/scan";
import type { ScanJob } from "@/domain/scans/queue";
import { CloudTasksQueue, CloudTasksQueueError, taskName } from "@/lib/scans/cloud-tasks-queue";
import { canCancel, canRetry, formatDuration, toScanView } from "@/lib/scans/view";
import { isValidWorkerSecret } from "@/lib/scans/worker-auth";

const JOB: ScanJob = {
  organizationId: "org1",
  scanId: "scan-1",
  stage: "detecting_flags",
  attempt: 1,
  correlationId: "scn_abcdef0123456789abcdef01",
};
const SECRET = "s".repeat(40);
const NOW = new Date("2026-05-01T10:00:00Z");

function queue(status = 200) {
  const fetchImpl = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
    async () => new Response("{}", { status }),
  );
  const q = new CloudTasksQueue({
    projectId: "proj",
    location: "europe-west1",
    queue: "scans",
    workerUrl: "https://app.example.com/api/internal/scans/worker",
    workerSecret: SECRET,
    getAccessToken: async () => "ya29.token",
    fetchImpl: fetchImpl as unknown as typeof fetch,
    now: () => NOW,
  });
  return { q, fetchImpl };
}

describe("CloudTasksQueue", () => {
  it("creates an authenticated HTTP task carrying the job, the secret header and the schedule", async () => {
    const { q, fetchImpl } = queue();
    await q.enqueue(JOB, { delayMs: 5000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      "https://cloudtasks.googleapis.com/v2/projects/proj/locations/europe-west1/queues/scans/tasks",
    );
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer ya29.token");
    const { task } = JSON.parse(String(init?.body)) as {
      task: {
        name: string;
        scheduleTime: string;
        httpRequest: { url: string; headers: Record<string, string>; body: string };
      };
    };
    expect(task.scheduleTime).toBe("2026-05-01T10:00:05.000Z");
    expect(task.name).toBe(
      taskName(
        { projectId: "proj", location: "europe-west1", queue: "scans" },
        JOB,
        String(NOW.getTime() + 5000),
      ),
    );
    expect(task.name).toMatch(/\/tasks\/scan-1-detecting_flags-1-\d+$/);
    expect(task.httpRequest.url).toBe("https://app.example.com/api/internal/scans/worker");
    expect(task.httpRequest.headers["X-Scan-Worker-Secret"]).toBe(SECRET);
    expect(JSON.parse(Buffer.from(task.httpRequest.body, "base64").toString("utf8"))).toEqual(JOB);
  });

  it("treats 409 (task already exists) as success and throws on other failures", async () => {
    await expect(queue(409).q.enqueue(JOB)).resolves.toBeUndefined();
    await expect(queue(403).q.enqueue(JOB)).rejects.toBeInstanceOf(CloudTasksQueueError);
    await expect(queue(503).q.enqueue(JOB)).rejects.toMatchObject({ status: 503 });
  });

  it("sanitizes task identifiers", () => {
    const name = taskName(
      { projectId: "p", location: "l", queue: "q" },
      { ...JOB, scanId: "a/b c" },
      "1",
    );
    expect(name.split("/tasks/")[1]).toBe("a-b-c-detecting_flags-1-1");
  });
});

describe("isValidWorkerSecret", () => {
  it("accepts only an exact match and rejects missing values", () => {
    expect(isValidWorkerSecret(SECRET, SECRET)).toBe(true);
    expect(isValidWorkerSecret(SECRET, `${SECRET}x`)).toBe(false);
    expect(isValidWorkerSecret(SECRET, "t".repeat(40))).toBe(false);
    expect(isValidWorkerSecret(SECRET, null)).toBe(false);
    expect(isValidWorkerSecret(undefined, SECRET)).toBe(false);
    expect(isValidWorkerSecret("", "")).toBe(false);
  });
});

describe("scan view helpers", () => {
  const scan = scanSchema.parse({
    organizationId: "org1",
    createdAt: NOW,
    updatedAt: NOW,
    repositoryId: "repo1",
    repositoryFullName: "acme/web",
    branch: "main",
    trigger: "manual",
    requestedBy: "u1",
    correlationId: "scn_abcdef0123456789abcdef01",
    currentStage: "failed",
    status: "failed",
    progress: 40,
    startedAt: NOW,
    completedAt: new Date(NOW.getTime() + 65_000),
    durationMs: 65_000,
    errors: [
      {
        code: "PROVIDER_UNAVAILABLE",
        message: "GitHub is down",
        stage: "detecting_flags",
        at: NOW,
        retryable: true,
      },
    ],
  });

  it("serializes dates to ISO strings for client components", () => {
    const view = toScanView("scan-1", scan);
    expect(view).toMatchObject({
      id: "scan-1",
      startedAt: "2026-05-01T10:00:00.000Z",
      completedAt: "2026-05-01T10:01:05.000Z",
      createdAt: "2026-05-01T10:00:00.000Z",
    });
    expect(view.errors[0]).toEqual({
      code: "PROVIDER_UNAVAILABLE",
      message: "GitHub is down",
      stage: "detecting_flags",
      at: "2026-05-01T10:00:00.000Z",
      retryable: true,
    });
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("formats durations", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(450)).toBe("450 ms");
    expect(formatDuration(12_400)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_725_000)).toBe("1h 2m");
  });

  it("allows cancel only for active scans not already cancelling, and retry only once for finished-unsuccessfully scans", () => {
    expect(canCancel({ status: "pending", cancelRequested: false })).toBe(true);
    expect(canCancel({ status: "running", cancelRequested: false })).toBe(true);
    expect(canCancel({ status: "running", cancelRequested: true })).toBe(false);
    expect(canCancel({ status: "completed", cancelRequested: false })).toBe(false);
    for (const status of ["failed", "cancelled", "partially_completed"] as const) {
      expect(canRetry({ status, retriedBy: null })).toBe(true);
      expect(canRetry({ status, retriedBy: "scan-2" })).toBe(false);
    }
    expect(canRetry({ status: "completed", retriedBy: null })).toBe(false);
    expect(canRetry({ status: "running", retriedBy: null })).toBe(false);
  });

  it("derives stepper states from the scan position and history", () => {
    const view = toScanView("scan-1", scan);
    expect(stageStates(view)).toEqual({
      fetching_repository: "done",
      detecting_flags: "failed",
      loading_usage_logs: "pending",
      computing_metrics: "pending",
      ai_enrichment: "pending",
      generating_findings: "pending",
    });
    const partial = stageStates({
      currentStage: "partially_completed",
      status: "partially_completed",
      degradedStages: ["ai_enrichment"],
      errors: [],
    });
    expect(Object.values(partial)).toEqual(["done", "done", "done", "done", "degraded", "done"]);
    const running = stageStates({
      currentStage: "computing_metrics",
      status: "running",
      degradedStages: [],
      errors: [],
    });
    expect(running.computing_metrics).toBe("current");
    expect(running.detecting_flags).toBe("done");
    const cancelled = stageStates({
      currentStage: "cancelled",
      status: "cancelled",
      degradedStages: [],
      errors: [],
    });
    expect(
      Object.values(cancelled).every((s) => s === "pending" || s === "done" || s === "skipped"),
    ).toBe(true);
  });
});
