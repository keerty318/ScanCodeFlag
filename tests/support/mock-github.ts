/**
 * Routing fetch mock for GitHub API tests. Routes are "METHOD /path" (path
 * without query); handlers return a MockResponse or a function of the request.
 * Every call is recorded, including headers and parsed JSON body.
 */

export interface MockResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = MockResponse | MockResponse[] | ((call: RecordedCall) => MockResponse);

export function mockGitHub(routes: Record<string, Handler>, base = "https://api.github.com") {
  const calls: RecordedCall[] = [];
  const queues = new Map<string, MockResponse[]>();

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.href.startsWith(base) ? url.pathname.replace(new URL(base).pathname.replace(/\/$/, ""), "") : url.href.split("?")[0]!;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const call: RecordedCall = {
      method,
      path,
      query: url.searchParams,
      headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);

    const key = `${method} ${path}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ message: `Unmocked ${key}` }), { status: 404 });

    let res: MockResponse;
    if (Array.isArray(handler)) {
      if (!queues.has(key)) queues.set(key, [...handler]);
      const queue = queues.get(key)!;
      res = queue.length > 1 ? queue.shift()! : queue[0]!;
    } else {
      res = typeof handler === "function" ? handler(call) : handler;
    }
    const status = res.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(res.body ?? {}), {
      status,
      headers: { "content-type": "application/json", ...res.headers },
    });
  }) as typeof fetch;

  return { fetchImpl, calls, callsTo: (key: string) => calls.filter((c) => `${c.method} ${c.path}` === key) };
}

export const ghRepo = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  name: "web",
  full_name: "acme/web",
  owner: { login: "acme" },
  html_url: "https://github.com/acme/web",
  default_branch: "main",
  private: true,
  visibility: "private",
  language: "TypeScript",
  archived: false,
  description: "Web app",
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
});
