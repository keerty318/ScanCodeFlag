import "server-only";
import { OrganizationService } from "@/domain/organizations/organization-service";
import { createDomainServices, type DomainServices } from "@/domain/services";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";
import { createAdminOrgStore } from "@/lib/firebase/server/org-store";
import { optionalReportFileStore } from "@/lib/firebase/server/admin-file-store";
import { GitHubWebhookService } from "@/domain/integrations/github-webhooks";
import { IntegrationService } from "@/domain/integrations/integration-service";
import { getRepositoryProvider } from "@/lib/integrations/registry";
import type { ScanQueue } from "@/domain/scans/queue";
import { getServerEnv } from "@/lib/env/server";
import { githubGateway } from "@/lib/integrations/git-gateway";
import { getScanRuntime, githubSources } from "@/lib/scans";
import { createAiService } from "@/lib/ai";
import { settingsCodeExplainer } from "@/domain/scans/defaults";

/** Composition root for server-side services (Admin SDK). */

let organizationService: OrganizationService | undefined;
let domainServices: DomainServices | undefined;
let integrationService: IntegrationService | undefined;

export function getOrganizationService(): OrganizationService {
  organizationService ??= new OrganizationService(createAdminOrgStore());
  return organizationService;
}

/** Resolves the scan queue lazily so a misconfigured driver fails at enqueue time, not at import. */
const lazyScanQueue: ScanQueue = {
  enqueue: (job, options) => getScanRuntime().queue.enqueue(job, options),
};

export function getDomainServices(): DomainServices {
  if (!domainServices) {
    const store = createAdminDataStore();
    domainServices = createDomainServices(
      store,
      optionalReportFileStore(getServerEnv().REPORT_STORAGE),
      undefined,
      lazyScanQueue,
      githubSources,
      githubGateway(store),
      getServerEnv().APP_URL ?? null,
      settingsCodeExplainer(store, createAiService()),
    );
  }
  return domainServices;
}

let webhookService: GitHubWebhookService | undefined;

export function getWebhookService(): GitHubWebhookService {
  if (!webhookService) {
    const domain = getDomainServices();
    webhookService = new GitHubWebhookService(createAdminDataStore(), domain.repos, domain.pullRequests);
  }
  return webhookService;
}

export function getIntegrationService(): IntegrationService {
  if (!integrationService) {
    const domain = getDomainServices();
    integrationService = new IntegrationService(
      createAdminDataStore(),
      domain.repos,
      domain.repositories,
      getRepositoryProvider,
    );
  }
  return integrationService;
}
