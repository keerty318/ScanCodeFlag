// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findInstallationForRepository,
  InstallationsLookupError,
  listAppInstallations,
  listAuthorizedRepositories,
  memoizedRepositoryLister,
  type AppInstallationSummary,
} from "@/lib/integrations/github/installations";

/**
 * The App-installations lookup used by `verify:github-pr-live`, with fetch
 * mocked: no request leaves the test, and no branch or pull request exists.
 */

const API = "https://api.github.com";
const JWT = "eyJhbGciOiJSUzI1NiJ9.FAKE-APP-JWT-PAYLOAD-0123456789abcdef.FAKE-SIGNATURE-0123456789abcdef";

const respond = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });
const fetchReturning = (...responses: Response[]) => {
  const queue = [...responses];
  return vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => queue.shift() ?? respond(500, "{}"));
};
const lookupError = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected an InstallationsLookupError");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(InstallationsLookupError);
      return e as InstallationsLookupError;
    },
  );

describe("listAppInstallations", () => {
  it("returns the installations from an array response, authenticated with the App JWT", async () => {
    const fetchImpl = fetchReturning(
      respond(200, JSON.stringify([
        { id: 11, account: { login: "acme" }, suspended_at: null },
        { id: 12, account: { login: "old-org" }, suspended_at: "2026-01-02T00:00:00Z" },
      ])),
    );
    const result = await listAppInstallations({ apiUrl: `${API}/`, appJwt: JWT, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result).toEqual([
      { id: "11", accountLogin: "acme", suspended: false },
      { id: "12", accountLogin: "old-org", suspended: true },
    ]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${API}/app/installations?per_page=100`);
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${JWT}`, accept: "application/vnd.github+json" });
    expect(init?.method ?? "GET").toBe("GET");
  });

  it("follows pagination, and accepts an empty array", async () => {
    const fetchImpl = fetchReturning(
      respond(200, JSON.stringify([{ id: 1, account: null, suspended_at: null }]), { link: `<${API}/app/installations?per_page=100&page=2>; rel="next", <${API}/app/installations?per_page=100&page=2>; rel="last"` }),
      respond(200, JSON.stringify([{ id: 2 }])),
    );
    expect(await listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchImpl as unknown as typeof fetch })).toEqual([
      { id: "1", accountLogin: null, suspended: false },
      { id: "2", accountLogin: null, suspended: false },
    ]);
    expect(fetchImpl.mock.calls[1]![0]).toBe(`${API}/app/installations?per_page=100&page=2`);
    expect(await listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(200, "[]")) as unknown as typeof fetch })).toEqual([]);
  });

  it("explains HTTP 401 and 403 with GitHub's message and what to check, never the JWT", async () => {
    const e401 = await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(401, JSON.stringify({ message: "A JSON web token could not be decoded", documentation_url: "https://docs.github.com/rest" }))) as unknown as typeof fetch }));
    expect(e401).toMatchObject({ code: "http_error", status: 401 });
    expect(e401.message).toContain("HTTP 401: A JSON web token could not be decoded");
    expect(e401.message).toMatch(/GITHUB_APP_ID.*GITHUB_APP_PRIVATE_KEY.*clock/);

    const e403 = await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(403, JSON.stringify({ message: "Forbidden" }))) as unknown as typeof fetch }));
    expect(e403).toMatchObject({ code: "http_error", status: 403 });
    expect(e403.message).toContain("HTTP 403: Forbidden");

    // A body without a message (or not JSON) still names the status.
    const bare = await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(502, "<html>Bad gateway</html>")) as unknown as typeof fetch }));
    expect(bare.message).toBe("GitHub refused to list the App's installations (HTTP 502).");

    // GitHub's message is masked if it ever echoed something credential-like.
    const echoed = await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(401, JSON.stringify({ message: `Bad credentials ${JWT}` }))) as unknown as typeof fetch }));
    for (const e of [e401, e403, bare, echoed]) expect(e.message).not.toContain(JWT);
  });

  it("rejects unexpected shapes: an object, null, or items without a numeric id", async () => {
    const shape = (body: unknown) => lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(200, JSON.stringify(body))) as unknown as typeof fetch }));
    expect(await shape({ total_count: 1, installations: [{ id: 1 }] })).toMatchObject({ code: "unexpected_shape", message: expect.stringContaining("expected an array of installations, got object") });
    expect((await shape(null)).message).toContain("got null");
    expect((await shape([{ id: "11" }])).message).toContain("got an array with unexpected items");
    expect((await shape("installations")).code).toBe("unexpected_shape");
  });

  it("reports invalid JSON and network failures without throwing raw errors", async () => {
    const invalid = await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: fetchReturning(respond(200, "[{ id: 1, ")) as unknown as typeof fetch }));
    expect(invalid).toMatchObject({ code: "invalid_json", message: "GitHub's installations response wasn't valid JSON." });

    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await lookupError(listAppInstallations({ apiUrl: API, appJwt: JWT, fetchImpl: offline as unknown as typeof fetch }))).toMatchObject({ code: "network_error", message: expect.stringContaining("TypeError") });
  });
});

describe("findInstallationForRepository", () => {
  const installs: AppInstallationSummary[] = [
    { id: "1", accountLogin: "acme", suspended: true },
    { id: "2", accountLogin: "acme", suspended: false },
    { id: "3", accountLogin: "other", suspended: false },
  ];
  const repos: Record<string, { owner: string; name: string }[][]> = {
    "1": [[{ owner: "acme", name: "disposable" }]],
    "2": [[{ owner: "acme", name: "web" }], [{ owner: "Acme", name: "Disposable" }]],
    "3": [[{ owner: "other", name: "disposable" }]],
  };
  const lister = () =>
    vi.fn(async (installationId: string, page: number) => {
      const pages = repos[installationId]!;
      return { items: pages[page - 1] ?? [], nextPage: page < pages.length ? page + 1 : null };
    });

  it("ignores suspended installations and picks the active one that can see the repository (across pages, any case)", async () => {
    const list = lister();
    expect(await findInstallationForRepository(installs, "acme/disposable", list)).toBe("2");
    expect(list.mock.calls.map(([id]) => id)).not.toContain("1");
    expect(list.mock.calls).toEqual([
      ["2", 1],
      ["2", 2],
    ]);
  });

  it("returns null when only a suspended installation (or none) can see it", async () => {
    const list = lister();
    expect(await findInstallationForRepository([installs[0]!], "acme/disposable", list)).toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(await findInstallationForRepository(installs, "acme/missing", lister())).toBeNull();
    expect(await findInstallationForRepository([], "acme/web", lister())).toBeNull();
  });
});

describe("verify:github-pr-live keeps its safety checks", () => {
  // The live script itself never runs under `npm test`; this checks its source still has the guards.
  const source = readFileSync(join(process.cwd(), "scripts/live-pr/pr-live.live.ts"), "utf8");

  it("uses the validated lookup and stops before any write when it fails", () => {
    expect(source).toContain("listAppInstallations(");
    expect(source).toContain("findInstallationForRepository(");
    expect(source).toMatch(/No cleanup was attempted/);
    expect(source).not.toMatch(/\/app\/installations"/); // no unvalidated inline call left
  });

  it("still requires the explicit opt-ins and the write allowlist", () => {
    expect(source).toContain('process.env.LIVE_GITHUB_ALLOW_WRITES !== "yes"');
    expect(source).toContain('process.env.LIVE_PR_REPO_IS_DISPOSABLE !== "yes"');
    expect(source).toContain("function guardedFetch(");
    expect(source).toContain("expect(net.refused).toEqual([]);");
  });
});

describe("shared repository listing (live-scan)", () => {
  const installs: AppInstallationSummary[] = [
    { id: "1", accountLogin: "acme", suspended: true },
    { id: "2", accountLogin: "acme", suspended: false },
    { id: "3", accountLogin: "other", suspended: false },
  ];
  const pages: Record<string, { owner: string; name: string; primaryLanguage: string | null }[][]> = {
    "1": [[{ owner: "acme", name: "secret-old", primaryLanguage: "Go" }]],
    "2": [[{ owner: "acme", name: "web", primaryLanguage: "TypeScript" }], [{ owner: "acme", name: "api", primaryLanguage: null }]],
    "3": [[{ owner: "other", name: "site", primaryLanguage: "HTML" }]],
  };
  const backend = () =>
    vi.fn(async (installationId: string, page: number) => ({ items: pages[installationId]![page - 1] ?? [], nextPage: page < pages[installationId]!.length ? page + 1 : null }));

  it("lists every repository of the non-suspended installations, across pages", async () => {
    const list = backend();
    const all = await listAuthorizedRepositories(installs, list);
    expect(all.map((a) => `${a.installationId}:${a.repository.owner}/${a.repository.name}`)).toEqual(["2:acme/web", "2:acme/api", "3:other/site"]);
    expect(list.mock.calls.map(([id]) => id)).not.toContain("1");
  });

  it("fetches each installation page once when the list and the lookups share a memoized lister", async () => {
    const list = backend();
    const shared = memoizedRepositoryLister(list);
    await listAuthorizedRepositories(installs, shared);
    expect(await findInstallationForRepository(installs, "acme/api", shared)).toBe("2");
    expect(await findInstallationForRepository(installs, "other/site", shared)).toBe("3");
    // A repository only a suspended installation grants is neither listed nor scannable.
    expect(await findInstallationForRepository(installs, "acme/secret-old", shared)).toBeNull();
    expect(list.mock.calls).toEqual([
      ["2", 1],
      ["2", 2],
      ["3", 1],
    ]);
  });

  it("doesn't cache a failed page, so it can be retried", async () => {
    let fail = true;
    const list = vi.fn(async () => {
      if (fail) throw new Error("HTTP 502");
      return { items: [{ owner: "acme", name: "web" }], nextPage: null };
    });
    const shared = memoizedRepositoryLister(list);
    await expect(shared("2", 1)).rejects.toThrow("HTTP 502");
    fail = false;
    await expect(shared("2", 1)).resolves.toMatchObject({ items: [{ name: "web" }] });
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe("scan:live keeps its safety checks", () => {
  const source = readFileSync(join(process.cwd(), "scripts/live-scan/live-scan.live.ts"), "utf8");

  it("uses the shared, validated installation lookup and stops before scanning when it fails", () => {
    for (const fn of ["listAppInstallations(", "findInstallationForRepository(", "listAuthorizedRepositories(", "memoizedRepositoryLister("]) expect(source).toContain(fn);
    expect(source).toContain("Nothing was scanned.");
    expect(source).not.toMatch(/\/app\/installations"/); // no unvalidated inline call left
  });

  it("scans only LIVE_REPOS that an active installation authorizes, and stays read-only", () => {
    expect(source).toContain("process.env.LIVE_REPOS");
    expect(source).toContain("Not authorized by the GitHub App installation; not scanned.");
    // Writes are refused before they are sent (only the installation token may be minted), and asserted afterwards.
    expect(source).toContain("Read-only live scan refused a GitHub write");
    expect(source).toMatch(/access_tokens\$\/\.test\(url\.pathname\)/);
    expect(source).toContain("expect(net.refused).toEqual([]);");
    expect(source).toContain("expect(writes).toEqual([]);");
    // In-memory database and file store: nothing is written to Firestore or Storage.
    expect(source).toContain("new MemoryFileStore()");
    expect(source).toContain('vi.mock("@/lib/firebase/server/admin-data-store"');
  });
});
