import "server-only";
import { createHash } from "node:crypto";
import { type PageResult, type ProviderRepository, type RepoRef } from "@/domain/integrations/repository-provider";
import type { AccountMatch } from "@/domain/integrations/github-account";
import type { UserRepositoryAccess } from "@/domain/integrations/integration-service";
import type { GitHubIdentity } from "@/domain/models/integration";
import { encodePath, GitHubClient } from "@/lib/integrations/github/api-client";
import { toRepository, type GhRepo } from "@/lib/integrations/github/github-provider";

/**
 * GitHub as the authenticated user (GitHub App user-to-server token). GitHub
 * limits such a token to repositories both the user and the App installation
 * can access, which is what makes the import list "repositories you may
 * import". The token never leaves this module or the encrypted session cookie.
 */

export const USER_REPOSITORIES_PAGE_SIZE = 50;

export const sha256Hex = (value: string) => createHash("sha256").update(value.trim().toLowerCase()).digest("hex");

export class GitHubUserAccess implements UserRepositoryAccess {
  private readonly client: GitHubClient;
  readonly accountMatch: AccountMatch;

  constructor(
    readonly identity: GitHubIdentity,
    readonly installationId: string,
    options: { apiUrl: string; token: string; fetchImpl?: typeof fetch; accountMatch?: AccountMatch },
  ) {
    this.accountMatch = options.accountMatch ?? "none";
    this.client = new GitHubClient({ baseUrl: options.apiUrl, getToken: async () => options.token, fetchImpl: options.fetchImpl ?? fetch, maxRetries: 1 });
  }

  async listInstallationRepositories(installationId: string, page: number): Promise<PageResult<ProviderRepository>> {
    const result = await this.client.page<{ total_count: number; repositories: GhRepo[] }>(`/user/installations/${encodeURIComponent(installationId)}/repositories`, page, USER_REPOSITORIES_PAGE_SIZE);
    return { items: (result.data.repositories ?? []).map(toRepository), nextPage: result.nextPage, totalCount: result.data.total_count };
  }

  async getRepository(repo: RepoRef): Promise<ProviderRepository> {
    return toRepository(await this.client.get<GhRepo>(`/repos/${encodePath(repo.owner)}/${encodePath(repo.name)}`));
  }
}

/**
 * Revokes a user token on GitHub (DELETE /applications/{client_id}/token,
 * authenticated with the App's client credentials). Best effort: false when
 * GitHub couldn't be asked; the token also expires on its own.
 */
export async function revokeUserToken(options: { apiUrl: string; clientId: string; clientSecret: string; fetchImpl?: typeof fetch }, token: string): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${options.apiUrl}/applications/${encodeURIComponent(options.clientId)}/token`, {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(5000),
    });
    return response.status === 204 || response.status === 404;
  } catch {
    return false;
  }
}

/** GitHub's OAuth page for the App's user authorization (same callback as the install flow). */
export function userAuthorizeUrl(webUrl: string, clientId: string, state: string, redirectUri: string, loginHint?: string): string {
  const url = new URL(`${webUrl}/login/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  // Only suggests the account on GitHub's sign-in page; GitHub authenticates the user.
  if (loginHint) url.searchParams.set("login", loginHint);
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}
