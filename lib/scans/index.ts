import "server-only";
import { after } from "next/server";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { createAiService } from "@/lib/ai";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { StageError, type ScanSourceFactory } from "@/domain/scans/ports";
import type { EnqueueOptions, ScanJob, ScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { ProviderRepositorySource } from "@/domain/detection/sources";
import { RepositoryIdentityError, verifyRepositoryIdentity } from "@/domain/integrations/repository-identity";
import { createDomainServices } from "@/domain/services";
import { getServerEnv } from "@/lib/env/server";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";
import { optionalReportFileStore } from "@/lib/firebase/server/admin-file-store";
import { getAdminApp } from "@/lib/firebase/server/admin";
import { getRepositoryProvider } from "@/lib/integrations/registry";
import { CloudTasksQueue } from "@/lib/scans/cloud-tasks-queue";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";

/**
 * Server composition for scans: queue driver selection, worker and runner.
 *
 *   SCAN_QUEUE_DRIVER=inline       steps run after the response via next/server `after()`
 *                                  (one process; fine locally and on always-on servers)
 *   SCAN_QUEUE_DRIVER=cloud-tasks  durable Cloud Tasks queue → /api/internal/scans/worker
 */

/** Longest inline backoff; Cloud Tasks handles long delays natively. */
const MAX_INLINE_DELAY_MS = 30_000;

/** Opens GitHub repositories through the organization's App installation. */
export const githubSources: ScanSourceFactory = {
  async open(organizationId, repository, branch) {
    if (isLegacyDemoRepository(repository.data)) {
      throw new StageError("SOURCE_UNAVAILABLE", "This sample repository came from the removed demo mode and can't be scanned. Connect a GitHub repository instead.");
    }
    if (repository.data.provider !== "github") {
      throw new StageError("SOURCE_UNAVAILABLE", `Scanning ${repository.data.provider} repositories isn't supported yet.`);
    }
    const store = createAdminDataStore();
    const { repos } = createDomainServices(store);
    const integration = await repos.integrations.get(organizationId, "github");
    if (!integration || integration.data.status !== "active") {
      throw new StageError("INTEGRATION_DISCONNECTED", "GitHub is not connected for this organization.");
    }
    const provider = getRepositoryProvider("github");
    const connection = { provider: "github" as const, installationId: integration.data.installationId };
    try {
      const { ref } = await verifyRepositoryIdentity(provider, connection, repository.data);
      return new ProviderRepositorySource(provider, connection, ref, branch);
    } catch (error) {
      if (error instanceof RepositoryIdentityError) throw new StageError("REPOSITORY_IDENTITY_CHANGED", error.message);
      throw error;
    }
  },
};

class AfterResponseQueue implements ScanQueue {
  runner: ScanRunner | null = null;
  async enqueue(job: ScanJob, options: EnqueueOptions = {}) {
    after(async () => {
      const delay = Math.min(options.delayMs ?? 0, MAX_INLINE_DELAY_MS);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      try {
        await this.runner!.runStep(job);
      } catch (error) {
        // Never let a background step crash the server; stale-scan recovery resumes it.
        jsonConsoleLogger.log({
          severity: "ERROR",
          message: "Inline scan step crashed",
          correlationId: job.correlationId,
          scanId: job.scanId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}

let cached: { queue: ScanQueue; runner: ScanRunner } | undefined;

export function getScanRuntime(): { queue: ScanQueue; runner: ScanRunner } {
  if (cached) return cached;
  const env = getServerEnv();
  const store = createAdminDataStore();
  let queue: ScanQueue;
  let inline: AfterResponseQueue | null = null;

  if (env.SCAN_QUEUE_DRIVER === "cloud-tasks") {
    const projectId = env.FIREBASE_PROJECT_ID ?? env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!projectId || !env.CLOUD_TASKS_LOCATION || !env.CLOUD_TASKS_QUEUE || !env.SCAN_WORKER_URL || !env.SCAN_WORKER_SECRET) {
      throw new Error("SCAN_QUEUE_DRIVER=cloud-tasks needs CLOUD_TASKS_LOCATION, CLOUD_TASKS_QUEUE, SCAN_WORKER_URL and SCAN_WORKER_SECRET.");
    }
    queue = new CloudTasksQueue({
      projectId,
      location: env.CLOUD_TASKS_LOCATION,
      queue: env.CLOUD_TASKS_QUEUE,
      workerUrl: env.SCAN_WORKER_URL,
      workerSecret: env.SCAN_WORKER_SECRET,
      getAccessToken: async () => {
        const credential = getAdminApp().options.credential;
        if (!credential) throw new Error("No Google credential available for Cloud Tasks.");
        return (await credential.getAccessToken()).access_token;
      },
    });
  } else {
    inline = new AfterResponseQueue();
    queue = inline;
  }

  const reportFiles = optionalReportFileStore(getServerEnv().REPORT_STORAGE);
  const services = createDomainServices(store, reportFiles, undefined, queue);
  const now = () => new Date();
  const worker = new ScanWorker({
    store,
    repos: services.repos,
    flags: services.flags,
    findings: services.findings,
    ports: defaultPipelinePorts(store, services.repos, githubSources, now, createAiService(), reportFiles),
    logger: jsonConsoleLogger,
    now,
  });
  const runner = new ScanRunner(worker, queue);
  if (inline) inline.runner = runner;
  cached = { queue, runner };
  return cached;
}
