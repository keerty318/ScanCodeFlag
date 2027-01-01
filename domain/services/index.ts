import { createRepositories } from "@/domain/data/repositories";
import type { FileStore } from "@/domain/data/file-store";
import type { DataStore } from "@/domain/data/store";
import { EvaluationService } from "@/domain/evaluation/evaluation";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import type { ScanQueue } from "@/domain/scans/queue";
import { CodeCleanupService, type CodeExplainer } from "@/domain/services/code-cleanup-service";
import { CommentService } from "@/domain/services/comment-service";
import { ReportService } from "@/domain/services/report-service";
import { FindingService } from "@/domain/services/finding-service";
import { FlagService } from "@/domain/services/flag-service";
import { PatchService } from "@/domain/services/patch-service";
import { PullRequestService, type GitProviderGateway } from "@/domain/services/pull-request-service";
import { RepositoryService } from "@/domain/services/repository-service";
import { ScanService } from "@/domain/services/scan-service";
import { SettingsService } from "@/domain/services/settings-service";
import { UsageImportService } from "@/domain/services/usage-import-service";

export {
  CommentService,
  FindingService,
  FlagService,
  PullRequestService,
  RepositoryService,
  ScanService,
  SettingsService,
  UsageImportService,
};

/** Wires every domain service to one DataStore. */
/** Used when no queue is wired: scans can be created but nothing processes them. */
const noopScanQueue: ScanQueue = { enqueue: async () => undefined };

export function createDomainServices(
  store: DataStore,
  /**
   * Optional object storage, used only to cache generated CSV reports. Null
   * (the default, and the Firebase Spark setup) generates reports on download.
   */
  reportFiles: FileStore | null = null,
  now?: () => Date,
  scanQueue: ScanQueue = noopScanQueue,
  /** Repository access for patch generation (GitHub in production; in-memory in tests). */
  sources: ScanSourceFactory | null = null,
  /** Git provider access for opening cleanup PRs (GitHub in production; mocked in tests). */
  gitGateway: GitProviderGateway | null = null,
  /** Public app URL for links in PR bodies. */
  appUrl: string | null = null,
  /** Advisory AI explanations of unused-code findings (null = none). */
  codeExplainer: CodeExplainer | null = null,
) {
  const repos = createRepositories(store);
  const flags = new FlagService(store, repos);
  const patches = new PatchService(store, repos, sources, now);
  const scans = new ScanService(store, repos, scanQueue, now);
  const usageImports = new UsageImportService(store, repos, flags, now);
  const pullRequests = new PullRequestService(store, repos, patches, gitGateway, { appUrl, now });
  const codeCleanup = new CodeCleanupService(store, repos, sources, patches, pullRequests, codeExplainer, now);
  return {
    repos,
    codeCleanup,
    reports: new ReportService(store, repos, reportFiles, now),
    repositories: new RepositoryService(store, repos),
    scans,
    flags,
    findings: new FindingService(store, repos, now),
    usageImports,
    pullRequests,
    comments: new CommentService(store, repos),
    settings: new SettingsService(store, repos, now),
    patches,
    evaluation: new EvaluationService(repos),
  };
}
export type DomainServices = ReturnType<typeof createDomainServices>;
