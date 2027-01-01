import "server-only";
import { z } from "zod";
import { redactSecrets } from "@/domain/security/redact";

/**
 * The GitHub App's own installations (`GET /app/installations`, App JWT), and
 * which one can see a given repository. Used by the live harnesses; the app
 * itself links one installation per organization through the install flow.
 * Error messages carry GitHub's status and short message, never the JWT.
 */

export interface AppInstallationSummary {
  id: string;
  accountLogin: string | null;
  suspended: boolean;
}

export type InstallationsErrorCode = "http_error" | "invalid_json" | "unexpected_shape" | "network_error";

export class InstallationsLookupError extends Error {
  constructor(
    readonly code: InstallationsErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "InstallationsLookupError";
  }
}

const installationsSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string() }).nullable().optional(),
    suspended_at: z.string().nullable().optional(),
  }),
);

const MAX_PAGES = 10;

const HINTS: Record<number, string> = {
  401: "Check that GITHUB_APP_ID belongs to the App whose private key is in GITHUB_APP_PRIVATE_KEY, that the key hasn't been revoked, and that this machine's clock is correct (the App JWT is time-limited).",
  403: "The App JWT was accepted but not allowed to list installations; check the App ID and that you're calling the App's own API.",
  404: "GitHub doesn't know this App; check GITHUB_APP_ID.",
};

/** GitHub's `message` field, shortened and with anything credential-like masked. */
async function gitHubMessage(response: Response): Promise<string | null> {
  const text = await response.text().catch(() => "");
  try {
    const message = (JSON.parse(text) as { message?: unknown }).message;
    return typeof message === "string" && message.trim() ? redactSecrets(message.trim()).slice(0, 200) : null;
  } catch {
    return null;
  }
}

function nextPageUrl(link: string | null): string | null {
  return link?.split(",").map((p) => /<([^>]+)>;\s*rel="next"/.exec(p)?.[1]).find(Boolean) ?? null;
}

export async function listAppInstallations(options: { apiUrl: string; appJwt: string; fetchImpl?: typeof fetch }): Promise<AppInstallationSummary[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const out: AppInstallationSummary[] = [];
  let url: string | null = `${options.apiUrl.replace(/\/+$/, "")}/app/installations?per_page=100`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { authorization: `Bearer ${options.appJwt}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
    } catch (error) {
      throw new InstallationsLookupError("network_error", `GitHub couldn't be reached to list the App's installations (${error instanceof Error ? error.name : "network error"}).`);
    }
    if (!response.ok) {
      const message = await gitHubMessage(response);
      throw new InstallationsLookupError(
        "http_error",
        `GitHub refused to list the App's installations (HTTP ${response.status}${message ? `: ${message}` : ""}). ${HINTS[response.status] ?? ""}`.trim(),
        response.status,
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new InstallationsLookupError("invalid_json", "GitHub's installations response wasn't valid JSON.", response.status);
    }
    const parsed = installationsSchema.safeParse(body);
    if (!parsed.success) {
      const got = Array.isArray(body) ? "an array with unexpected items" : body === null ? "null" : typeof body;
      throw new InstallationsLookupError("unexpected_shape", `GitHub's installations response had an unexpected shape (expected an array of installations, got ${got}).`, response.status);
    }
    out.push(...parsed.data.map((i) => ({ id: String(i.id), accountLogin: i.account?.login ?? null, suspended: Boolean(i.suspended_at) })));
    url = nextPageUrl(response.headers.get("link"));
  }
  return out;
}

/**
 * The first non-suspended installation whose repository list includes
 * `fullName` (owner/name, case-insensitive), or null. Suspended installations
 * are never queried.
 */
export async function findInstallationForRepository(
  installations: readonly AppInstallationSummary[],
  fullName: string,
  listRepositories: (installationId: string, page: number) => Promise<{ items: { owner: string; name: string }[]; nextPage: number | null }>,
): Promise<string | null> {
  const wanted = fullName.toLowerCase();
  for (const installation of installations) {
    if (installation.suspended) continue;
    for (let page: number | null = 1; page; ) {
      const list = await listRepositories(installation.id, page);
      if (list.items.some((r) => `${r.owner}/${r.name}`.toLowerCase() === wanted)) return installation.id;
      page = list.nextPage;
    }
  }
  return null;
}

type RepositoryLister<T extends { owner: string; name: string }> = (installationId: string, page: number) => Promise<{ items: T[]; nextPage: number | null }>;

/** Each (installation, page) is fetched once, however often it is asked for (shares pages between listing and lookup). */
export function memoizedRepositoryLister<T extends { owner: string; name: string }>(list: RepositoryLister<T>): RepositoryLister<T> {
  const cache = new Map<string, Promise<{ items: T[]; nextPage: number | null }>>();
  return (installationId, page) => {
    const key = `${installationId}\u0000${page}`;
    let result = cache.get(key);
    if (!result) {
      result = list(installationId, page);
      // A failed page isn't cached, so a later call can retry it.
      result.catch(() => cache.delete(key));
      cache.set(key, result);
    }
    return result;
  };
}

/** Every repository of every non-suspended installation (all pages), with the installation that grants it. */
export async function listAuthorizedRepositories<T extends { owner: string; name: string }>(
  installations: readonly AppInstallationSummary[],
  list: RepositoryLister<T>,
): Promise<{ installationId: string; repository: T }[]> {
  const out: { installationId: string; repository: T }[] = [];
  for (const installation of installations) {
    if (installation.suspended) continue;
    for (let page: number | null = 1; page; ) {
      const result = await list(installation.id, page);
      out.push(...result.items.map((repository) => ({ installationId: installation.id, repository })));
      page = result.nextPage;
    }
  }
  return out;
}
