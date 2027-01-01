import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ProviderAuthError } from "@/domain/integrations/repository-provider";
import type { GitHubIdentity } from "@/domain/models/integration";
import { GitHubClient } from "@/lib/integrations/github/api-client";
import { revokeUserToken } from "@/lib/integrations/github/user-access";

/**
 * GitHub App installation flow.
 *
 *  1. An admin starts the flow; we redirect to github.com/apps/<slug>/installations/new
 *     with a signed, expiring `state` bound to (organizationId, uid).
 *  2. GitHub redirects to our Setup URL with installation_id, setup_action, state
 *     and — because "Request user authorization (OAuth) during installation" is
 *     enabled — a one-time OAuth `code`.
 *  3. We verify the state, exchange the code for a short-lived user token, and
 *     confirm the installation appears in that user's /user/installations.
 *     This stops anyone from linking an installation id they don't control.
 *     The user token is used once and discarded.
 */

const STATE_TTL_MS = 10 * 60 * 1000;

import { GITHUB_LOGIN } from "@/domain/integrations/github-account";

export { GITHUB_LOGIN };

const statePayloadSchema = z.object({
  organizationId: z.string().min(1),
  uid: z.string().min(1),
  nonce: z.string().min(16),
  exp: z.number().int(),
  /** The GitHub name the user typed, if any. Only compared after connecting; never authorization. */
  accountHint: z.string().regex(GITHUB_LOGIN).optional(),
  /** A typed email, as a SHA-256 hash only (the state travels through GitHub). Compared after connecting; never authorization. */
  emailHintSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** install: the App installation flow; authorize: GitHub user authorization to choose repositories. */
  purpose: z.enum(["install", "authorize"]).default("install"),
});
export type InstallState = z.output<typeof statePayloadSchema>;

function hmac(secret: string, data: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

export function signInstallState(
  secret: string,
  input: { organizationId: string; uid: string; accountHint?: string; emailHintSha256?: string; purpose?: InstallState["purpose"] },
  now: Date = new Date(),
): string {
  return issueInstallState(secret, input, now).state;
}

/**
 * A signed state plus its random nonce. The nonce also goes into an httpOnly
 * cookie (GITHUB_STATE_COOKIE) on the browser that starts the flow; the
 * callback accepts the state only together with that cookie and deletes it,
 * so a state works once, and only in the browser that started it (no CSRF,
 * no replay of a callback URL, no login CSRF with someone else's code).
 */
export function issueInstallState(
  secret: string,
  input: { organizationId: string; uid: string; accountHint?: string; emailHintSha256?: string; purpose?: InstallState["purpose"] },
  now: Date = new Date(),
): { state: string; nonce: string } {
  const nonce = randomBytes(16).toString("base64url");
  const payload: z.input<typeof statePayloadSchema> = { ...input, nonce, exp: now.getTime() + STATE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { state: `${body}.${hmac(secret, body).toString("base64url")}`, nonce };
}

export const GITHUB_STATE_COOKIE = "scf_github_state";

/** Sent only to the GitHub routes (the callback reads it), for the state's lifetime. */
export function stateCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/api/integrations/github", maxAge: Math.floor(STATE_TTL_MS / 1000) };
}

/** The state's nonce equals the one in this browser's state cookie (constant time). */
export function stateMatchesCookie(state: InstallState, cookie: string | undefined): boolean {
  if (!cookie) return false;
  const a = Buffer.from(state.nonce);
  const b = Buffer.from(cookie);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Returns the payload when the signature is valid and unexpired; otherwise null. */
export function verifyInstallState(secret: string, token: string, now: Date = new Date()): InstallState | null {
  const [body, signature, ...rest] = token.split(".");
  if (!body || !signature || rest.length) return null;
  const expected = hmac(secret, body);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = statePayloadSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    return payload.exp > now.getTime() ? payload : null;
  } catch {
    return null;
  }
}

/**
 * True when the user typed a GitHub name that matches neither the account the
 * App was installed on nor the GitHub user who authorized. Only a warning.
 */
export function accountHintMismatch(hint: string | undefined, ...actual: (string | null | undefined)[]): boolean {
  if (!hint) return false;
  return !actual.some((login) => login && login.toLowerCase() === hint.toLowerCase());
}

export function installUrl(webUrl: string, slug: string, state: string, suggestedTargetId?: number): string {
  const url = new URL(`${webUrl}/apps/${encodeURIComponent(slug)}/installations/new`);
  url.searchParams.set("state", state);
  // Only pre-selects the account on GitHub's page; GitHub still asks the user to choose and confirm.
  if (suggestedTargetId) url.searchParams.set("suggested_target_id", String(suggestedTargetId));
  return url.toString();
}

/**
 * Resolves a GitHub user or organization name to its numeric id, only to
 * pre-select it on the install page. This is NOT authorization: the callback
 * still verifies the installation with the user's own GitHub authorization.
 * Returns "not_found" for an unknown account and null when GitHub can't be
 * asked (rate limit, network): the flow then continues without a suggestion.
 */
export async function findGitHubAccountId(apiUrl: string, login: string, fetchImpl: typeof fetch = fetch): Promise<number | "not_found" | null> {
  if (!GITHUB_LOGIN.test(login)) return "not_found";
  try {
    const response = await fetchImpl(`${apiUrl}/users/${encodeURIComponent(login)}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "scancodeflag" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404) return "not_found";
    if (!response.ok) return null;
    const id = (await response.json()) as { id?: unknown };
    return typeof id.id === "number" && id.id > 0 ? id.id : null;
  } catch {
    return null;
  }
}

const tokenExchangeSchema = z.union([
  z.object({ access_token: z.string().min(1) }),
  z.object({ error: z.string(), error_description: z.string().optional() }),
]);

export interface VerifyInstallationOptions {
  webUrl: string;
  apiUrl: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
}

const githubUserSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1).max(100) });

/** True when the user who completed the OAuth step can access `installationId`. */
export async function userCanAccessInstallation(
  options: VerifyInstallationOptions,
  code: string,
  installationId: string,
): Promise<boolean> {
  return (await verifyInstallationAccess(options, code, installationId)) !== null;
}

/** Exchanges the one-time OAuth code for a GitHub App user token (server-side, with the App's client secret). */
export async function exchangeUserCode(options: VerifyInstallationOptions, code: string): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${options.webUrl}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: options.clientId, client_secret: options.clientSecret, code }),
  });
  if (!response.ok) throw new ProviderAuthError("GitHub authorization failed. Try again.");
  const exchange = tokenExchangeSchema.parse(await response.json());
  if ("error" in exchange) throw new ProviderAuthError("GitHub authorization code was invalid or expired.");
  return exchange.access_token;
}

/** True when the user behind `token` can access `installationId` (their own /user/installations). */
export async function tokenCanAccessInstallation(options: Pick<VerifyInstallationOptions, "apiUrl" | "fetchImpl">, token: string, installationId: string): Promise<boolean> {
  const client = new GitHubClient({ baseUrl: options.apiUrl, getToken: async () => token, fetchImpl: options.fetchImpl ?? fetch });
  for (let page: number | null = 1; page !== null; ) {
    const result: { data: { installations: { id: number }[] }; nextPage: number | null } = await client.page("/user/installations", page);
    if (result.data.installations.some((i) => String(i.id) === installationId)) return true;
    page = result.nextPage;
  }
  return false;
}

/** This App's installations the user behind `token` can access (GitHub's /user/installations, all pages). */
export async function userAppInstallations(
  options: Pick<VerifyInstallationOptions, "apiUrl" | "fetchImpl">,
  token: string,
): Promise<{ id: string; accountLogin: string | null; suspended: boolean }[]> {
  const client = new GitHubClient({ baseUrl: options.apiUrl, getToken: async () => token, fetchImpl: options.fetchImpl ?? fetch });
  const out: { id: string; accountLogin: string | null; suspended: boolean }[] = [];
  for (let page: number | null = 1; page !== null; ) {
    const result: { data: { installations: { id: number; account?: { login?: string } | null; suspended_at?: string | null }[] }; nextPage: number | null } = await client.page("/user/installations", page);
    for (const i of result.data.installations) out.push({ id: String(i.id), accountLogin: i.account?.login ?? null, suspended: Boolean(i.suspended_at) });
    page = result.nextPage;
  }
  return out;
}

/** The authenticated GitHub user behind `token`. */
export async function authenticatedGitHubUser(options: Pick<VerifyInstallationOptions, "apiUrl" | "fetchImpl">, token: string): Promise<GitHubIdentity> {
  const client = new GitHubClient({ baseUrl: options.apiUrl, getToken: async () => token, fetchImpl: options.fetchImpl ?? fetch });
  const user = githubUserSchema.parse(await client.get("/user"));
  return { githubUserId: String(user.id), githubLogin: user.login };
}

/**
 * Verifies, with the one-time OAuth code, that the GitHub user who just
 * authorized can access `installationId`, and returns that user's GitHub
 * identity (null when they can't). The user token is returned separately for
 * the short repository-selection session (encrypted cookie, never Firestore);
 * callers store only the identity.
 */
export async function verifyInstallationAccess(
  options: VerifyInstallationOptions,
  code: string,
  installationId: string,
): Promise<(GitHubIdentity & { accessToken?: string }) | null> {
  const token = await exchangeUserCode(options, code);
  try {
    if (!(await tokenCanAccessInstallation(options, token, installationId))) {
      // A token for someone who can't use the installation is never kept.
      await revokeUserToken(options, token);
      return null;
    }
    return { ...(await authenticatedGitHubUser(options, token)), accessToken: token };
  } catch (error) {
    await revokeUserToken(options, token);
    throw error;
  }
}
