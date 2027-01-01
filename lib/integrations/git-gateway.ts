import "server-only";
import { createRepositories } from "@/domain/data/repositories";
import type { DataStore } from "@/domain/data/store";
import { verifyRepositoryIdentity } from "@/domain/integrations/repository-identity";
import { ProviderNotConfiguredError } from "@/domain/integrations/repository-provider";
import type { GitProviderGateway } from "@/domain/services/pull-request-service";
import { getRepositoryProvider } from "@/lib/integrations/registry";

/**
 * Production gateway: resolves the organization's GitHub App installation and
 * the provider client. Credentials (installation tokens) never leave the
 * provider; callers only see an opaque connection.
 */
export function githubGateway(store: DataStore): GitProviderGateway {
  const repos = createRepositories(store);
  return {
    async forRepository(organizationId, repository) {
      if (repository.data.provider !== "github") {
        throw new ProviderNotConfiguredError(`Pull requests for ${repository.data.provider} repositories aren't supported yet.`);
      }
      const integration = await repos.integrations.get(organizationId, "github");
      if (!integration || integration.data.status !== "active") {
        throw new ProviderNotConfiguredError("GitHub is not connected for this organization.");
      }
      const provider = getRepositoryProvider("github");
      const connection = { provider: "github" as const, installationId: integration.data.installationId };
      // The installation must still reach the same GitHub repository that was connected.
      const { ref } = await verifyRepositoryIdentity(provider, connection, repository.data);
      return { provider, connection, repo: ref };
    },
  };
}
