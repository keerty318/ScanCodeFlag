import "server-only";
import { sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { ProviderAuthError, ProviderNotFoundError, ProviderError } from "@/domain/integrations/repository-provider";

/**
 * GitHub App authentication.
 *
 *   App JWT (RS256, ≤10 min)  ──POST /app/installations/{id}/access_tokens──►  installation token (1 h)
 *
 * Installation tokens are cached in memory per installation and refreshed
 * 5 minutes before expiry (or immediately after a 401). They are never
 * persisted, logged or returned to callers outside lib/integrations.
 */

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** iat is backdated 60s for clock drift; exp is 9 minutes (GitHub max is 10). */
export function createAppJwt(appId: string, privateKey: KeyObject, now: Date = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 60 + 9 * 60, iss: appId }));
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

const tokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string(),
});

interface CachedToken {
  token: string;
  expiresAt: number;
}

export interface GitHubAppAuthOptions {
  appId: string;
  privateKey: KeyObject;
  apiUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class GitHubAppAuth {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: GitHubAppAuthOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  appJwt(): string {
    return createAppJwt(this.options.appId, this.options.privateKey, this.now());
  }

  /** Returns a valid installation token, minting one if missing or near expiry. */
  async installationToken(installationId: string): Promise<string> {
    const cached = this.cache.get(installationId);
    if (cached && cached.expiresAt - this.now().getTime() > REFRESH_MARGIN_MS) return cached.token;

    // De-duplicate concurrent refreshes for the same installation.
    const pending = this.inflight.get(installationId);
    if (pending) return pending;
    const request = this.mint(installationId).finally(() => this.inflight.delete(installationId));
    this.inflight.set(installationId, request);
    return request;
  }

  /** Drops a cached token (after a 401) so the next call mints a fresh one. */
  invalidate(installationId: string): void {
    this.cache.delete(installationId);
  }

  private async mint(installationId: string): Promise<string> {
    if (!/^\d+$/.test(installationId)) throw new ProviderError("Invalid installation id");
    const response = await this.fetchImpl(
      `${this.options.apiUrl}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.appJwt()}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "feature-flag-manager",
        },
      },
    );
    if (response.status === 404) throw new ProviderNotFoundError("The GitHub App installation no longer exists.");
    if (response.status === 401) throw new ProviderAuthError("GitHub rejected the App credentials. Check GITHUB_APP_ID and the private key.");
    if (response.status === 403) {
      throw new ProviderAuthError("The GitHub App installation is suspended or lacks access.");
    }
    if (!response.ok) throw new ProviderError(`GitHub token request failed (${response.status})`, response.status);

    const parsed = tokenResponseSchema.parse(await response.json());
    this.cache.set(installationId, { token: parsed.token, expiresAt: Date.parse(parsed.expires_at) });
    return parsed.token;
  }
}
