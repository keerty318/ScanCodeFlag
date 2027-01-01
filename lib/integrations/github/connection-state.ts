import "server-only";
import type { GitHubConnectionState } from "@/components/repositories/github-connection-card";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { isProviderConfigured } from "@/lib/integrations/registry";
import { getIntegrationService } from "@/lib/server/services";

/** The organization's GitHub connection as the connection card shows it (shared by /repositories and /settings/integrations). */
export async function githubConnectionState(
  organizationId: string,
): Promise<GitHubConnectionState> {
  const integration = await getIntegrationService().getIntegration(organizationId);
  if (integration?.data.status === "active") {
    return {
      kind: "connected",
      accountLogin: integration.data.accountLogin,
      accountType: integration.data.accountType,
      repositorySelection: integration.data.repositorySelection,
      authorizedBy: integration.data.authorizedBy?.githubLogin ?? null,
    };
  }
  if (!isProviderConfigured("github")) {
    const config = getGitHubConfig();
    return {
      kind: "not_configured",
      missing: config.configured ? [] : config.missing,
      invalid: config.configured ? [] : config.invalid,
    };
  }
  if (integration?.data.status === "suspended")
    return { kind: "suspended", accountLogin: integration.data.accountLogin };
  if (integration?.data.status === "removed")
    return { kind: "disconnected", accountLogin: integration.data.accountLogin };
  return { kind: "not_connected" };
}
