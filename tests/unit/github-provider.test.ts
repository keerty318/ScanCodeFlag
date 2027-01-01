// @vitest-environment node
import { generateKeyPairSync, verify } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderAuthError,
  ProviderNotFoundError,
  ProviderPermissionError,
  ProviderRateLimitError,
  ProviderValidationError,
} from "@/domain/integrations/repository-provider";
import { GitHubClient, encodePath } from "@/lib/integrations/github/api-client";
import { GitHubAppAuth, createAppJwt } from "@/lib/integrations/github/app-auth";
import { parsePrivateKey, resolveGitHubConfig } from "@/lib/integrations/github/config";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { parseServerEnv } from "@/lib/env/server";
import { ghRepo, mockGitHub } from "../support/mock-github";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const NOW = new Date("2026-03-01T12:00:00Z");
const conn = { provider: "github" as const, installationId: "42" };
const repo = { owner: "acme", name: "web" };
const noSleep = vi.fn(async () => undefined);

function tokenRoute(token = "ghs_installation_token", expiresAt = "2026-03-01T13:00:00Z") {
  return {
    "POST /app/installations/42/access_tokens": {
      status: 201,
      body: { token, expires_at: expiresAt },
    },
  };
}

function setupProvider(routes: Parameters<typeof mockGitHub>[0]) {
  const gh = mockGitHub({ ...tokenRoute(), ...routes });
  const auth = new GitHubAppAuth({
    appId: "1234",
    privateKey,
    apiUrl: "https://api.github.com",
    fetchImpl: gh.fetchImpl,
    now: () => NOW,
  });
  const provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth,
    fetchImpl: gh.fetchImpl,
    sleep: noSleep,
  });
  return { gh, auth, provider };
}

beforeEach(() => noSleep.mockClear());

// ------------------------------------------------------------- app auth

describe("GitHub App authentication", () => {
  it("signs an RS256 JWT with backdated iat, ≤10 minute expiry and the app id as issuer", () => {
    const jwt = createAppJwt("1234", privateKey, NOW);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    const nowSec = NOW.getTime() / 1000;
    expect(claims.iss).toBe("1234");
    expect(claims.iat).toBe(nowSec - 60);
    expect(claims.exp - nowSec).toBeLessThanOrEqual(600);
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("caches installation tokens and refreshes them 5 minutes before expiry", async () => {
    let now = NOW;
    let n = 0;
    const gh = mockGitHub({
      "POST /app/installations/42/access_tokens": () => ({
        status: 201,
        body: {
          token: `token-${++n}`,
          expires_at: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
        },
      }),
    });
    const auth = new GitHubAppAuth({
      appId: "1",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl: gh.fetchImpl,
      now: () => now,
    });
    expect(await auth.installationToken("42")).toBe("token-1");
    now = new Date(NOW.getTime() + 50 * 60 * 1000);
    expect(await auth.installationToken("42")).toBe("token-1");
    now = new Date(NOW.getTime() + 56 * 60 * 1000);
    expect(await auth.installationToken("42")).toBe("token-2");
    expect(gh.calls[0]!.headers.authorization).toMatch(/^Bearer ey/);
  });

  it("de-duplicates concurrent token requests", async () => {
    const gh = mockGitHub(tokenRoute());
    const auth = new GitHubAppAuth({
      appId: "1",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl: gh.fetchImpl,
      now: () => NOW,
    });
    await Promise.all([
      auth.installationToken("42"),
      auth.installationToken("42"),
      auth.installationToken("42"),
    ]);
    expect(gh.calls).toHaveLength(1);
  });

  it("maps token failures to clear errors", async () => {
    const make = (status: number) =>
      new GitHubAppAuth({
        appId: "1",
        privateKey,
        apiUrl: "https://api.github.com",
        fetchImpl: mockGitHub({ "POST /app/installations/42/access_tokens": { status } }).fetchImpl,
      });
    await expect(make(404).installationToken("42")).rejects.toBeInstanceOf(ProviderNotFoundError);
    await expect(make(401).installationToken("42")).rejects.toBeInstanceOf(ProviderAuthError);
    await expect(make(201).installationToken("abc")).rejects.toThrow(/Invalid installation id/);
  });
});

// ------------------------------------------------------------- client

describe("GitHubClient", () => {
  const client = (
    gh: ReturnType<typeof mockGitHub>,
    tokens = ["t1", "t2"],
    onUnauthorized = vi.fn(),
  ) => {
    let i = 0;
    return new GitHubClient({
      baseUrl: "https://api.github.com",
      getToken: async () => tokens[Math.min(i, tokens.length - 1)]!,
      onUnauthorized: () => {
        i++;
        onUnauthorized();
      },
      fetchImpl: gh.fetchImpl,
      sleep: noSleep,
    });
  };

  it("refreshes the token once after a 401 and retries", async () => {
    const gh = mockGitHub({
      "GET /x": (c) =>
        c.headers.authorization === "Bearer t1" ? { status: 401 } : { body: { ok: 1 } },
    });
    const onUnauthorized = vi.fn();
    expect(await client(gh, ["t1", "t2"], onUnauthorized).get("/x")).toEqual({ ok: 1 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("gives up after one refresh when the token keeps failing", async () => {
    const gh = mockGitHub({ "GET /x": { status: 401 } });
    await expect(client(gh).get("/x")).rejects.toBeInstanceOf(ProviderAuthError);
    expect(gh.calls).toHaveLength(2);
  });

  it("raises a rate-limit error with the reset time instead of sleeping for an hour", async () => {
    const reset = Math.floor(NOW.getTime() / 1000) + 1800;
    const gh = mockGitHub({
      "GET /x": {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      },
    });
    const error = await client(gh)
      .get("/x")
      .catch((e) => e);
    expect(error).toBeInstanceOf(ProviderRateLimitError);
    expect((error as ProviderRateLimitError).resetAt?.getTime()).toBe(reset * 1000);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it("waits out short secondary rate limits (Retry-After) and retries", async () => {
    const gh = mockGitHub({
      "GET /x": [{ status: 429, headers: { "retry-after": "3" } }, { body: { ok: true } }],
    });
    expect(await client(gh).get("/x")).toEqual({ ok: true });
    expect(noSleep).toHaveBeenCalledWith(3000);
  });

  it("does not wait for long Retry-After values", async () => {
    const gh = mockGitHub({ "GET /x": { status: 429, headers: { "retry-after": "600" } } });
    await expect(client(gh).get("/x")).rejects.toBeInstanceOf(ProviderRateLimitError);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it("retries server errors with backoff, then succeeds or fails", async () => {
    const ok = mockGitHub({ "GET /x": [{ status: 502 }, { status: 503 }, { body: { ok: 1 } }] });
    expect(await client(ok).get("/x")).toEqual({ ok: 1 });
    expect(noSleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([250, 500]);
    const bad = mockGitHub({ "GET /x": { status: 500 } });
    await expect(client(bad).get("/x")).rejects.toThrow(/500/);
  });

  it("maps 403/404/422 and never leaks the token", async () => {
    const gh = mockGitHub({
      "GET /forbidden": {
        status: 403,
        body: { message: "Resource not accessible by integration" },
      },
      "GET /missing": { status: 404 },
      "POST /invalid": { status: 422, body: { message: "Reference already exists" } },
    });
    const c = client(gh, ["ghs_secret"]);
    const forbidden = (await c.get("/forbidden").catch((e: unknown) => e)) as Error;
    expect(forbidden).toBeInstanceOf(ProviderPermissionError);
    expect(forbidden.message).toContain("Resource not accessible");
    await expect(c.get("/missing")).rejects.toBeInstanceOf(ProviderNotFoundError);
    const invalid = (await c.post("/invalid", {}).catch((e: unknown) => e)) as Error;
    expect(invalid).toBeInstanceOf(ProviderValidationError);
    for (const e of [forbidden, invalid])
      expect(JSON.stringify(e) + e.message).not.toContain("ghs_secret");
  });

  it("parses the next page from the Link header", async () => {
    const gh = mockGitHub({
      "GET /items": (c) =>
        c.query.get("page") === "1"
          ? {
              body: [1],
              headers: {
                link: '<https://api.github.com/items?page=2&per_page=100>; rel="next", <https://api.github.com/items?page=5>; rel="last"',
              },
            }
          : { body: [2] },
    });
    expect(await client(gh).page("/items", 1)).toEqual({ data: [1], nextPage: 2 });
    expect(await client(gh).page("/items", 2)).toEqual({ data: [2], nextPage: null });
  });

  it("encodes path segments", () => {
    expect(encodePath("src/a b/c#d.ts")).toBe("src/a%20b/c%23d.ts");
  });
});

// ------------------------------------------------------------- provider

describe("GitHubRepositoryProvider", () => {
  it("reads installation metadata with the App JWT, not an installation token", async () => {
    const { gh, provider } = setupProvider({
      "GET /app/installations/42": {
        body: {
          id: 42,
          account: { login: "acme", type: "Organization" },
          repository_selection: "selected",
          suspended_at: null,
        },
      },
    });
    expect(await provider.getInstallation(conn)).toEqual({
      installationId: "42",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "selected",
      suspended: false,
    });
    expect(gh.callsTo("POST /app/installations/42/access_tokens")).toHaveLength(0);
    expect(gh.calls[0]!.headers.authorization).toMatch(/^Bearer ey/);
  });

  it("lists repositories with pagination and maps metadata", async () => {
    const { gh, provider } = setupProvider({
      "GET /installation/repositories": {
        body: {
          total_count: 2,
          repositories: [
            ghRepo(),
            ghRepo({
              id: 102,
              name: "api",
              full_name: "acme/api",
              private: false,
              visibility: "public",
            }),
          ],
        },
        headers: { link: '<https://api.github.com/installation/repositories?page=2>; rel="next"' },
      },
    });
    const result = await provider.listRepositories(conn);
    expect(result.nextPage).toBe(2);
    expect(result.totalCount).toBe(2);
    expect(result.items[0]).toMatchObject({
      externalId: "101",
      owner: "acme",
      name: "web",
      defaultBranch: "main",
      visibility: "private",
      primaryLanguage: "TypeScript",
    });
    expect(result.items[1]!.visibility).toBe("public");
    expect(gh.callsTo("GET /installation/repositories")[0]!.headers.authorization).toBe(
      "Bearer ghs_installation_token",
    );
  });

  it("gets repository metadata, branches and languages", async () => {
    const { provider } = setupProvider({
      "GET /repos/acme/web": { body: ghRepo({ default_branch: "develop" }) },
      "GET /repos/acme/web/branches": {
        body: [{ name: "main", commit: { sha: "abc123" }, protected: true }],
      },
      "GET /repos/acme/web/languages": { body: { TypeScript: 9000, CSS: 1000 } },
    });
    expect((await provider.getRepository(conn, repo)).defaultBranch).toBe("develop");
    expect((await provider.listBranches(conn, repo)).items).toEqual([
      { name: "main", commitSha: "abc123", protected: true },
    ]);
    expect(await provider.detectLanguages(conn, repo)).toEqual({ TypeScript: 9000, CSS: 1000 });
  });

  it("rejects invalid repository names before calling GitHub", async () => {
    const { gh, provider } = setupProvider({});
    await expect(
      provider.getRepository(conn, { owner: "../x", name: "web" }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
    expect(gh.calls).toHaveLength(0);
  });

  describe("readFile", () => {
    const content = (text: string, extra: Record<string, unknown> = {}) => ({
      type: "file",
      path: "src/flags.ts",
      sha: "f1",
      size: Buffer.byteLength(text),
      encoding: "base64",
      content: Buffer.from(text)
        .toString("base64")
        .replace(/(.{20})/g, "$1\n"),
      ...extra,
    });

    it("decodes base64 content at a ref", async () => {
      const { gh, provider } = setupProvider({
        "GET /repos/acme/web/contents/src/flags.ts": {
          body: content("export const on = isEnabled('beta');"),
        },
      });
      const file = await provider.readFile(conn, repo, "src/flags.ts", "develop");
      expect(file).toMatchObject({
        path: "src/flags.ts",
        content: "export const on = isEnabled('beta');",
        truncated: false,
      });
      expect(gh.calls.at(-1)!.query.get("ref")).toBe("develop");
    });

    it("returns null for missing files and rejects directories", async () => {
      const { provider } = setupProvider({
        "GET /repos/acme/web/contents/dir": { body: [{ type: "file" }] },
      });
      expect(await provider.readFile(conn, repo, "nope.ts", "main")).toBeNull();
      await expect(provider.readFile(conn, repo, "dir", "main")).rejects.toBeInstanceOf(
        ProviderValidationError,
      );
    });

    it("skips files over the size limit and falls back to the blob API for large files", async () => {
      const big = setupProvider({
        "GET /repos/acme/web/contents/big.json": { body: { ...content("x"), size: 5_000_000 } },
      });
      expect(await big.provider.readFile(conn, repo, "big.json", "main")).toMatchObject({
        content: null,
        truncated: true,
      });

      const blob = setupProvider({
        "GET /repos/acme/web/contents/mid.ts": {
          body: { ...content("x"), content: "", encoding: "none", size: 10 },
        },
        "GET /repos/acme/web/git/blobs/f1": {
          body: { content: Buffer.from("from blob").toString("base64"), encoding: "base64" },
        },
      });
      expect((await blob.provider.readFile(conn, repo, "mid.ts", "main"))?.content).toBe(
        "from blob",
      );
    });

    it("reads empty files without calling the blob API", async () => {
      // GitHub returns base64 with empty content for an empty file (e.g. a Python __init__.py).
      const { gh, provider } = setupProvider({
        "GET /repos/acme/web/contents/pkg/__init__.py": { body: { ...content(""), path: "pkg/__init__.py", size: 0 } },
      });
      expect(await provider.readFile(conn, repo, "pkg/__init__.py", "main")).toMatchObject({ content: "", truncated: false });
      expect(gh.calls.some((c) => c.path.includes("/git/blobs/"))).toBe(false);
    });

    it("returns null content for binary files", async () => {
      const { provider } = setupProvider({
        "GET /repos/acme/web/contents/logo.png": {
          body: {
            ...content("x"),
            content: Buffer.from([0x89, 0x50, 0x00, 0x01]).toString("base64"),
          },
        },
      });
      expect((await provider.readFile(conn, repo, "logo.png", "main"))?.content).toBeNull();
    });
  });

  const MAIN_SHA = "1".repeat(40);
  const MAIN_HEAD = { body: { object: { sha: MAIN_SHA } } };

  it("lists files recursively, skipping submodules", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/main": MAIN_HEAD,
      [`GET /repos/acme/web/git/trees/${MAIN_SHA}`]: {
        body: {
          truncated: false,
          tree: [
            { path: "src", type: "tree", sha: "t1" },
            { path: "src/a.ts", type: "blob", size: 10, sha: "b1" },
            { path: "vendor/lib", type: "commit", sha: "c1" },
          ],
        },
      },
    });
    const result = await provider.listFiles(conn, repo, "main");
    expect(result.entries).toEqual([
      { path: "src", type: "directory", size: null, sha: "t1" },
      { path: "src/a.ts", type: "file", size: 10, sha: "b1" },
    ]);
    expect(gh.calls.at(-1)!.query.get("recursive")).toBe("1");
  });

  it("walks directories when GitHub truncates the recursive listing, skipping dependency folders", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/main": MAIN_HEAD,
      [`GET /repos/acme/web/git/trees/${MAIN_SHA}`]: (call) =>
        call.query.get("recursive")
          ? { body: { truncated: true, tree: [{ path: "src", type: "tree", sha: "t1" }] } }
          : {
              body: {
                truncated: false,
                tree: [
                  { path: "src", type: "tree", sha: "t1" },
                  { path: "node_modules", type: "tree", sha: "t9" },
                  { path: "package.json", type: "blob", size: 20, sha: "b0" },
                ],
              },
            },
      "GET /repos/acme/web/git/trees/t1": {
        body: { truncated: false, tree: [{ path: "a.ts", type: "blob", size: 10, sha: "b1" }, { path: "lib", type: "tree", sha: "t2" }] },
      },
      "GET /repos/acme/web/git/trees/t2": { body: { truncated: false, tree: [{ path: "b.py", type: "blob", size: 5, sha: "b2" }] } },
    });
    const result = await provider.listFiles(conn, repo, "main");
    expect(result.truncated).toBe(false);
    expect(result.entries.filter((e) => e.type === "file").map((e) => e.path).sort()).toEqual(["package.json", "src/a.ts", "src/lib/b.py"]);
    expect(gh.callsTo("GET /repos/acme/web/git/trees/t9")).toHaveLength(0);
  });

  it("reports the listing as truncated when one directory is still too large", async () => {
    const { provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/main": MAIN_HEAD,
      [`GET /repos/acme/web/git/trees/${MAIN_SHA}`]: (call) =>
        call.query.get("recursive")
          ? { body: { truncated: true, tree: [] } }
          : { body: { truncated: true, tree: [{ path: "a.ts", type: "blob", size: 1, sha: "b1" }] } },
    });
    expect((await provider.listFiles(conn, repo, "main")).truncated).toBe(true);
  });

  it("reads the committed diff, finds an open pull request for a branch, and reports merge settings and permissions", async () => {
    const base = "b".repeat(40);
    const head = "a".repeat(40);
    const { gh, provider } = setupProvider({
      [`GET /repos/acme/web/compare/${base}...${head}`]: {
        body: {
          files: [
            { filename: "src/a.ts", status: "modified", additions: 1, deletions: 4, patch: "@@ -1,4 +1,1 @@" },
            { filename: "src/old.ts", status: "removed", additions: 0, deletions: 3 },
          ],
        },
      },
      "GET /repos/acme/web/pulls": { body: [{ number: 9, html_url: "https://github.com/acme/web/pull/9", state: "open", merged_at: null, title: "t", head: { ref: "scancodeflag/cleanup-s-1", sha: head }, base: { ref: "main" }, updated_at: null }] },
      "GET /repos/acme/web": { body: ghRepo({ allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: true }) },
      "GET /app/installations/42": { body: { id: 42, account: { login: "acme", type: "Organization" }, repository_selection: "all", suspended_at: null, permissions: { contents: "write", pull_requests: "write" } } },
    });
    expect(await provider.compareCommits(conn, repo, base, head)).toEqual({
      files: [
        { path: "src/a.ts", status: "modified", additions: 1, deletions: 4, patch: "@@ -1,4 +1,1 @@" },
        { path: "src/old.ts", status: "removed", additions: 0, deletions: 3, patch: null },
      ],
      additions: 1,
      deletions: 7,
    });
    await expect(provider.compareCommits(conn, repo, "main", head)).rejects.toBeInstanceOf(ProviderValidationError);
    expect(await provider.findOpenPullRequest(conn, repo, { head: "scancodeflag/cleanup-s-1", base: "main" })).toMatchObject({ number: 9, state: "open" });
    expect(gh.callsTo("GET /repos/acme/web/pulls")[0]!.query.get("head")).toBe("acme:scancodeflag/cleanup-s-1");
    expect(await provider.findOpenPullRequest(conn, repo, { head: "other", base: "main" })).toBeNull();
    expect((await provider.getRepository(conn, repo)).mergeMethods).toEqual(["squash", "rebase"]);
    expect((await provider.getInstallation(conn)).permissions).toEqual({ contents: "write", pull_requests: "write" });
  });

  it("creates a branch from another branch's head", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/main": { body: { object: { sha: "base-sha" } } },
      "POST /repos/acme/web/git/refs": { status: 201, body: {} },
    });
    expect(
      await provider.createBranch(conn, repo, { name: "ffm/cleanup-1", fromBranch: "main" }),
    ).toEqual({
      name: "ffm/cleanup-1",
      commitSha: "base-sha",
      protected: false,
    });
    expect(gh.callsTo("POST /repos/acme/web/git/refs")[0]!.body).toEqual({
      ref: "refs/heads/ffm/cleanup-1",
      sha: "base-sha",
    });
    await expect(
      provider.createBranch(conn, repo, { name: "bad..name", fromBranch: "main" }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
  });

  it("commits changes in one commit without force-pushing", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/ffm/cleanup-1": { body: { object: { sha: "head" } } },
      "GET /repos/acme/web/git/commits/head": { body: { sha: "head", tree: { sha: "tree0" } } },
      "POST /repos/acme/web/git/trees": { status: 201, body: { sha: "tree1" } },
      "POST /repos/acme/web/git/commits": { status: 201, body: { sha: "commit1" } },
      "PATCH /repos/acme/web/git/refs/heads/ffm/cleanup-1": { body: {} },
    });
    const result = await provider.commitChanges(conn, repo, {
      branch: "ffm/cleanup-1",
      message: "Remove stale flag",
      changes: [
        { path: "src/a.ts", content: "export {}\n" },
        { path: "src/old.ts", content: null },
      ],
    });
    expect(result).toEqual({ commitSha: "commit1" });
    expect(gh.callsTo("POST /repos/acme/web/git/trees")[0]!.body).toEqual({
      base_tree: "tree0",
      tree: [
        { path: "src/a.ts", mode: "100644", type: "blob", content: "export {}\n" },
        { path: "src/old.ts", mode: "100644", type: "blob", sha: null },
      ],
    });
    expect(gh.callsTo("POST /repos/acme/web/git/commits")[0]!.body).toEqual({
      message: "Remove stale flag",
      tree: "tree1",
      parents: ["head"],
    });
    expect(gh.callsTo("PATCH /repos/acme/web/git/refs/heads/ffm/cleanup-1")[0]!.body).toEqual({
      sha: "commit1",
      force: false,
    });
    await expect(
      provider.commitChanges(conn, repo, { branch: "x", message: "m", changes: [] }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
  });

  it("creates a pull request with the given branches and reports merged status", async () => {
    const pull = {
      number: 7,
      html_url: "https://github.com/acme/web/pull/7",
      state: "open",
      merged_at: null,
      draft: true,
      title: "Remove flag",
      head: { ref: "ffm/cleanup-1" },
      base: { ref: "main" },
      mergeable: true,
      updated_at: null,
    };
    const { gh, provider } = setupProvider({
      "POST /repos/acme/web/pulls": { status: 201, body: pull },
      "GET /repos/acme/web/pulls/7": {
        body: { ...pull, state: "closed", merged_at: "2026-03-02T00:00:00Z" },
      },
    });
    const created = await provider.createPullRequest(conn, repo, {
      title: "Remove flag",
      body: "Details",
      head: "ffm/cleanup-1",
      base: "main",
      draft: true,
    });
    expect(created).toMatchObject({ number: 7, state: "open", draft: true });
    expect(gh.callsTo("POST /repos/acme/web/pulls")[0]!.body).toMatchObject({
      head: "ffm/cleanup-1",
      base: "main",
      draft: true,
    });
    expect((await provider.getPullRequest(conn, repo, 7)).state).toBe("merged");
    await expect(provider.getPullRequest(conn, repo, 0)).rejects.toBeInstanceOf(
      ProviderValidationError,
    );
  });

  it("refreshes an expired installation token transparently", async () => {
    let issued = 0;
    const gh = mockGitHub({
      "POST /app/installations/42/access_tokens": () => ({
        status: 201,
        body: { token: `tok-${++issued}`, expires_at: "2026-03-01T13:00:00Z" },
      }),
      "GET /repos/acme/web/languages": (c) =>
        c.headers.authorization === "Bearer tok-1" ? { status: 401 } : { body: { Go: 1 } },
    });
    const auth = new GitHubAppAuth({
      appId: "1",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl: gh.fetchImpl,
      now: () => NOW,
    });
    const provider = new GitHubRepositoryProvider({
      apiUrl: "https://api.github.com",
      auth,
      fetchImpl: gh.fetchImpl,
      sleep: noSleep,
    });
    expect(await provider.detectLanguages(conn, repo)).toEqual({ Go: 1 });
    expect(issued).toBe(2);
  });
});

// ------------------------------------------------------------- config

describe("GitHub configuration", () => {
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  it("reports exactly which variables are missing", () => {
    const status = resolveGitHubConfig(parseServerEnv({ GITHUB_APP_ID: "1" }));
    expect(status.configured).toBe(false);
    if (!status.configured) expect(status.missing).toContain("GITHUB_APP_PRIVATE_KEY");
  });

  it("accepts escaped or base64 private keys and defaults to github.com", () => {
    expect(parsePrivateKey(pem.replace(/\n/g, "\\n")).asymmetricKeyType).toBe("rsa");
    expect(parsePrivateKey(Buffer.from(pem).toString("base64")).asymmetricKeyType).toBe("rsa");
    expect(() => parsePrivateKey("not a key")).toThrow(/not a valid PEM/);
    const status = resolveGitHubConfig(
      parseServerEnv({
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: pem,
        GITHUB_APP_SLUG: "ffm-app",
        GITHUB_APP_CLIENT_ID: "Iv1.abc",
        GITHUB_APP_CLIENT_SECRET: "secret",
        GITHUB_STATE_SECRET: "x".repeat(32),
      }),
    );
    expect(status.configured && status.config.apiUrl).toBe("https://api.github.com");
  });

  it("reports malformed values by name without taking the rest of the app down", () => {
    // A mistyped GitHub value used to make every server request fail at env parsing.
    const env = parseServerEnv({
      GITHUB_APP_ID: "my-app",
      GITHUB_APP_PRIVATE_KEY: "not a key",
      GITHUB_APP_SLUG: "My App",
      GITHUB_APP_CLIENT_ID: "Iv1.abc",
      GITHUB_APP_CLIENT_SECRET: "secret",
      GITHUB_STATE_SECRET: "short",
      GITHUB_API_URL: "nope",
    });
    const status = resolveGitHubConfig(env);
    expect(status.configured).toBe(false);
    if (!status.configured) {
      expect(status.missing).toEqual([]);
      expect(status.invalid.map((i) => i.variable).sort()).toEqual(["GITHUB_API_URL", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_SLUG", "GITHUB_STATE_SECRET"]);
      // Values are never echoed back.
      expect(JSON.stringify(status)).not.toMatch(/my-app|not a key|My App|short/);
    }
  });

  it("lists missing and invalid values together", () => {
    const status = resolveGitHubConfig(parseServerEnv({ GITHUB_APP_ID: "abc", GITHUB_STATE_SECRET: "x".repeat(40) }));
    expect(status).toMatchObject({
      configured: false,
      missing: ["GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET"],
      invalid: [expect.objectContaining({ variable: "GITHUB_APP_ID" })],
    });
  });
});

describe("resolveCommit (scan pinning)", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  it("resolves a branch head, including branch names with slashes", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/main": { body: { object: { sha: SHA } } },
      "GET /repos/acme/web/git/ref/heads/feature/new-checkout": { body: { object: { sha: SHA } } },
    });
    expect(await provider.resolveCommit(conn, repo, "main")).toBe(SHA);
    expect(await provider.resolveCommit(conn, repo, "feature/new-checkout")).toBe(SHA);
    expect(gh.callsTo("GET /repos/acme/web/git/ref/heads/feature/new-checkout")).toHaveLength(1);
  });

  it("returns a full SHA as is without calling GitHub, and rejects unsafe names", async () => {
    const { gh, provider } = setupProvider({});
    expect(await provider.resolveCommit(conn, repo, SHA)).toBe(SHA);
    expect(gh.calls.filter((c) => c.path.includes("/git/ref/"))).toHaveLength(0);
    await expect(provider.resolveCommit(conn, repo, "../main")).rejects.toThrow(/Invalid branch name/);
  });
});

describe("branch names with slashes", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const notEncoded = (gh: ReturnType<typeof mockGitHub>) =>
    expect(gh.calls.filter((c) => /%2f/i.test(c.path))).toEqual([]);

  it("lists files at the branch's commit: resolves feature/x first, never sends it to /git/trees", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/feature/new-checkout": { body: { object: { sha: SHA } } },
      [`GET /repos/acme/web/git/trees/${SHA}`]: {
        body: { truncated: false, tree: [{ path: "src/a.ts", type: "blob", size: 3, sha: "b1" }] },
      },
    });
    const result = await provider.listFiles(conn, repo, "feature/new-checkout");
    expect(result.entries.map((e) => e.path)).toEqual(["src/a.ts"]);
    expect(gh.calls.filter((c) => c.path.includes("/git/trees/")).map((c) => c.path)).toEqual([`/repos/acme/web/git/trees/${SHA}`]);
    notEncoded(gh);
  });

  it("lists a pinned commit without resolving anything", async () => {
    const { gh, provider } = setupProvider({
      [`GET /repos/acme/web/git/trees/${SHA}`]: { body: { truncated: false, tree: [] } },
    });
    await provider.listFiles(conn, repo, SHA);
    expect(gh.calls.filter((c) => c.path.includes("/git/ref/"))).toHaveLength(0);
  });

  it("reads repository activity by commit SHA", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/release/2026.10": { body: { object: { sha: SHA } } },
      [`GET /repos/acme/web/commits/${SHA}`]: { body: { commit: { committer: { date: "2026-10-01T00:00:00Z" } } } },
      "GET /repos/acme/web/commits": { body: [{ sha: SHA }] },
    });
    const activity = await provider.getRepositoryActivity(conn, repo, "release/2026.10", new Date("2026-07-01T00:00:00Z"));
    expect(activity).toMatchObject({ commitsSince: 1, truncated: false });
    expect(gh.callsTo("GET /repos/acme/web/commits")[0]!.query.get("sha")).toBe(SHA);
    notEncoded(gh);
  });

  it("creates and commits to cleanup branches with slashes, path segments kept", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/feature/new-checkout": { body: { object: { sha: SHA } } },
      "POST /repos/acme/web/git/refs": { status: 201, body: {} },
    });
    await provider.createBranch(conn, repo, { name: "scancodeflag/cleanup-1", fromBranch: "feature/new-checkout" });
    expect(gh.callsTo("POST /repos/acme/web/git/refs")[0]!.body).toEqual({ ref: "refs/heads/scancodeflag/cleanup-1", sha: SHA });
    notEncoded(gh);
  });
});

describe("commitChanges never creates an empty commit", () => {
  it("refuses when the new tree equals the parent's (the changes are already on the branch)", async () => {
    const { gh, provider } = setupProvider({
      "GET /repos/acme/web/git/ref/heads/ffm/cleanup-1": { body: { object: { sha: "head" } } },
      "GET /repos/acme/web/git/commits/head": { body: { sha: "head", tree: { sha: "tree0" } } },
      "POST /repos/acme/web/git/trees": { status: 201, body: { sha: "tree0" } },
    });
    await expect(
      provider.commitChanges(conn, repo, { branch: "ffm/cleanup-1", message: "m", changes: [{ path: "a.ts", content: "x" }] }),
    ).rejects.toThrow(/already contains these changes/);
    expect(gh.callsTo("POST /repos/acme/web/git/commits")).toHaveLength(0);
    expect(gh.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });
});
