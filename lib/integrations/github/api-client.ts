import "server-only";
import {
  ProviderAuthError,
  ProviderError,
  ProviderNotFoundError,
  ProviderPermissionError,
  ProviderRateLimitError,
  ProviderValidationError,
} from "@/domain/integrations/repository-provider";

/**
 * Minimal GitHub REST client (fetch-based, no SDK) with:
 *   - token injection + one automatic refresh-and-retry on 401
 *   - primary rate limits → ProviderRateLimitError (never sleeps until reset)
 *   - secondary rate limits / 5xx → bounded retries honouring Retry-After
 *   - Link-header pagination
 *   - typed error mapping that never includes tokens or response bodies
 */

export interface GitHubClientOptions {
  baseUrl: string;
  /** Returns the bearer credential (installation token or App JWT). */
  getToken: () => Promise<string>;
  /** Called after a 401 so the next getToken() mints a fresh token. */
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  /** Longest Retry-After (seconds) worth waiting for inside a request. */
  maxRetryAfterSeconds?: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  accept?: string;
}

export interface GitHubResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Encodes each path segment; keeps slashes between them. */
export function encodePath(path: string): string {
  return path
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
}

function nextPageFromLink(link: string | null): number | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) {
      const page = new URL(match[1]!).searchParams.get("page");
      return page ? Number(page) : null;
    }
  }
  return null;
}

async function safeMessage(response: Response): Promise<string | null> {
  try {
    const body = (await response.clone().json()) as { message?: unknown };
    return typeof body.message === "string" ? body.message.slice(0, 300) : null;
  } catch {
    return null;
  }
}

export class GitHubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly maxRetryAfterSeconds: number;

  constructor(private readonly options: GitHubClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryAfterSeconds = options.maxRetryAfterSeconds ?? 60;
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<GitHubResponse<T>> {
    const url = new URL(`${this.options.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.getToken();
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: options.accept ?? "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "feature-flag-manager",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
      } catch (error) {
        // DNS, TLS, connection reset, offline: a provider failure callers can classify (never a raw exception).
        throw new ProviderError(`GitHub couldn't be reached (${error instanceof Error ? error.name : "network error"}).`);
      }

      if (response.ok) {
        let data: T;
        try {
          data = response.status === 204 ? (undefined as T) : ((await response.json()) as T);
        } catch {
          throw new ProviderError("GitHub returned a response that isn't valid JSON.", response.status);
        }
        return { data, status: response.status, headers: response.headers };
      }

      // Expired/revoked token: refresh once and retry.
      if (response.status === 401 && !refreshed && this.options.onUnauthorized) {
        refreshed = true;
        this.options.onUnauthorized();
        continue;
      }

      const retryAfter = Number(response.headers.get("retry-after"));
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      const isRateLimited = response.status === 429 || (response.status === 403 && (remaining === "0" || retryAfter > 0));

      if (isRateLimited) {
        // Secondary limits send Retry-After; wait briefly if allowed.
        if (retryAfter > 0 && retryAfter <= this.maxRetryAfterSeconds && attempt < this.maxRetries) {
          await this.sleep(retryAfter * 1000);
          continue;
        }
        throw new ProviderRateLimitError(
          reset ? new Date(reset * 1000) : retryAfter ? new Date(Date.now() + retryAfter * 1000) : null,
        );
      }

      if (response.status >= 500 && attempt < this.maxRetries) {
        await this.sleep(250 * 2 ** attempt);
        continue;
      }

      const message = await safeMessage(response);
      switch (response.status) {
        case 401:
          throw new ProviderAuthError();
        case 403:
          throw new ProviderPermissionError(message ? `GitHub: ${message}` : undefined);
        case 404:
          throw new ProviderNotFoundError();
        case 405:
          // e.g. merge refused by branch protection; GitHub's message says why.
          throw new ProviderError(message ? `GitHub: ${message}` : "GitHub refused the operation (405).", 405);
        case 409:
        case 422:
          throw new ProviderValidationError(message ? `GitHub: ${message}` : "GitHub rejected the request.");
        default:
          throw new ProviderError(`GitHub request failed (${response.status})`, response.status);
      }
    }
  }

  get<T>(path: string, options?: RequestOptions) {
    return this.request<T>("GET", path, options).then((r) => r.data);
  }

  post<T>(path: string, body: unknown) {
    return this.request<T>("POST", path, { body }).then((r) => r.data);
  }

  patch<T>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, { body }).then((r) => r.data);
  }

  put<T>(path: string, body: unknown) {
    return this.request<T>("PUT", path, { body }).then((r) => r.data);
  }

  /** One page plus the next page number from the Link header. */
  async page<T>(path: string, page = 1, perPage = 100, query: RequestOptions["query"] = {}) {
    const res = await this.request<T>("GET", path, { query: { ...query, per_page: perPage, page } });
    return { data: res.data, nextPage: nextPageFromLink(res.headers.get("link")) };
  }
}
