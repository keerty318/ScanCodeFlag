import "server-only";
import {
  ProviderNotConfiguredError,
  type ProviderId,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";

/**
 * Resolves the server-side provider implementation. GitLab and Bitbucket share
 * the RepositoryProvider interface and the ProviderConnection union; they are
 * registered here once implemented.
 */

/** One provider (and App-auth token cache) per GitHub configuration: a changed key or App ID gets a new one. */
let github: { config: object; provider: GitHubRepositoryProvider } | undefined;

export function getRepositoryProvider(id: ProviderId): RepositoryProvider {
  switch (id) {
    case "github": {
      const status = getGitHubConfig();
      if (!status.configured) {
        const problems = [...status.missing.map((v) => `${v} missing`), ...status.invalid.map((i) => `${i.variable} invalid`)];
        throw new ProviderNotConfiguredError(`GitHub App is not configured (${problems.join(", ")}).`);
      }
      if (github?.config !== status.config) {
        github = {
          config: status.config,
          provider: new GitHubRepositoryProvider({
            apiUrl: status.config.apiUrl,
            auth: new GitHubAppAuth({
              appId: status.config.appId,
              privateKey: status.config.privateKey,
              apiUrl: status.config.apiUrl,
            }),
          }),
        };
      }
      return github.provider;
    }
    case "gitlab":
    case "bitbucket":
      throw new ProviderNotConfiguredError(`${id === "gitlab" ? "GitLab" : "Bitbucket"} support is not available yet.`);
  }
}

export function isProviderConfigured(id: ProviderId): boolean {
  return id === "github" && getGitHubConfig().configured;
}
