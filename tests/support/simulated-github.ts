import { structuredPatch } from "diff";
/**
 * Simulated GitHub HTTP API for integration tests: App JWT + installation
 * tokens, OAuth code exchange, /user, installation repositories, repository
 * metadata, branches, git trees and file contents. Each installation token
 * sees only its own repositories. No real GitHub account is contacted.
 */

export interface SimRepo {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  files: Record<string, string>;
}

export const CHECKOUT = 'export const pay = () => (isFeatureEnabled("new_checkout") ? "v2" : "v1");\n';

/** Permissions a correctly configured ScanCodeFlag App installation has. */
export const APP_PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write", checks: "read", statuses: "read" };

export function simulatedGitHub() {
  const world = {
    installations: new Map([
      [
        111,
        {
          account: "ada-gh",
          type: "User",
          suspended: false,
          repos: ["ada-gh/shop", "ada-gh/blog"],
        },
      ],
      [
        222,
        {
          account: "oscar-corp",
          type: "Organization",
          suspended: false,
          repos: ["oscar-corp/api"],
        },
      ],
    ]),
    repos: new Map<string, SimRepo>([
      [
        "ada-gh/shop",
        {
          id: 9001,
          owner: "ada-gh",
          name: "shop",
          private: true,
          files: { "src/pay.ts": CHECKOUT },
        },
      ],
      ["ada-gh/blog", { id: 9002, owner: "ada-gh", name: "blog", private: false, files: {} }],
      [
        "oscar-corp/api",
        {
          id: 9101,
          owner: "oscar-corp",
          name: "api",
          private: true,
          files: { "src/secret.ts": "export const x = 1;\n" },
        },
      ],
    ]),
    /**
     * OAuth code → GitHub user, and which installations that user can access.
     * `repos`: the installation repositories this user can personally access (default: all of them).
     * `emails`: verified emails GitHub shares (absent: /user/emails answers 403, as without the permission).
     */
    users: new Map<string, { id: number; login: string; installations: number[]; repos?: string[]; emails?: string[]; publicEmail?: string }>([
      ["code-ada", { id: 5001, login: "ada-gh", installations: [111] }],
      ["code-oscar", { id: 5002, login: "oscar-gh", installations: [222] }],
    ]),
    /** User tokens revoked through DELETE /applications/{client_id}/token (rejected afterwards). */
    revokedTokens: [] as string[],
    /** When set, the user-token repository endpoints answer with this HTTP status. */
    failUserRepoCalls: null as number | null,
    /** GitHub doesn't accept the App's JWT (private key rotated or deleted, wrong App id): every /app call answers 401. */
    rejectAppJwt: false,
    calls: [] as { method: string; path: string; token: string | null }[],
    /** Branches of every repository (all start at the same commit). */
    branches: ["main", "develop", "feature/new-checkout"],
    /** When set, every /repos/* call answers with this HTTP status. */
    failRepoCalls: null as number | null,
    /** Branch heads (default: every listed branch at INITIAL_SHA). */
    heads: new Map<string, string>(),
    /** Commits and trees created through the Git Data API (initial commit = the repo's files). */
    commits: new Map<string, { tree: string; parents: string[]; message: string }>(),
    trees: new Map<string, Record<string, string>>(),
    pulls: [] as { number: number; title: string; body: string; head: string; base: string; state: "open" | "closed"; merged: boolean; mergeCommitSha: string | null; headSha?: string | null }[],
    /** Every write request (POST/PATCH/PUT/DELETE) to a repository. */
    writes: [] as { method: string; path: string; body: unknown }[],
    /** CI results returned for any commit. */
    checkRuns: [] as { name: string; status: string; conclusion: string | null; html_url: string | null }[],
    /** When set, opening a pull request answers with this HTTP status. */
    failPulls: null as number | null,
    /** App installation permissions (every installation). */
    permissions: { ...APP_PERMISSIONS } as Record<string, string>,
    /** Repository merge settings (GitHub "Pull requests" settings). */
    mergeMethods: { merge: true, squash: true, rebase: false },
    /** Branch protection on the target branch: GitHub refuses merges without an approving review. */
    requireApprovingReview: false,
    /** Per pull request: GitHub's mergeability (default: clean; failing checks make it unstable). */
    mergeability: new Map<number, { mergeable: boolean | null; state: string }>(),
    /** When set, the merge endpoint answers with this HTTP status (e.g. 500). */
    failMerge: null as number | null,
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ghRepo = (r: SimRepo) => ({
    id: r.id,
    name: r.name,
    full_name: `${r.owner}/${r.name}`,
    owner: { login: r.owner },
    html_url: `https://github.com/${r.owner}/${r.name}`,
    default_branch: "main",
    private: r.private,
    visibility: r.private ? "private" : "public",
    language: "TypeScript",
    archived: false,
    description: null,
    updated_at: null,
    allow_merge_commit: world.mergeMethods.merge,
    allow_squash_merge: world.mergeMethods.squash,
    allow_rebase_merge: world.mergeMethods.rebase,
  });

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const auth = new Headers(init.headers).get("authorization");
    const token = auth?.replace(/^(Bearer|token) /, "") ?? null;
    world.calls.push({ method, path: url.pathname, token });
    const path = url.pathname;

    // OAuth code exchange (github.com) and the user-token endpoints.
    if (url.host === "github.com" && path === "/login/oauth/access_token") {
      const code = (JSON.parse(String(init.body)) as { code: string }).code;
      // A new authorization gets a working token (real GitHub issues a fresh one; here the token is per code).
      if (world.users.has(code)) world.revokedTokens = world.revokedTokens.filter((t) => t !== `ghu_${code}`);
      return world.users.has(code)
        ? json(200, { access_token: `ghu_${code}` })
        : json(200, { error: "bad_verification_code" });
    }
    if (method === "DELETE" && /^\/applications\/[^/]+\/token$/.test(path)) {
      world.revokedTokens.push((JSON.parse(String(init.body)) as { access_token: string }).access_token);
      return new Response(null, { status: 204 });
    }
    const user = token?.startsWith("ghu_") && !world.revokedTokens.includes(token) ? world.users.get(token.slice(4)) : undefined;
    // What a user token can reach: the user's installations' repositories that the user can access.
    const userCanSee = (fullName: string) =>
      !!user && user.installations.some((id) => world.installations.get(id)?.repos.includes(fullName)) && (!user.repos || user.repos.includes(fullName));
    let um = path.match(/^\/user\/installations\/(\d+)\/repositories$/);
    if (um) {
      if (!user) return json(401, { message: "Bad credentials" });
      if (world.failUserRepoCalls) return json(world.failUserRepoCalls, { message: "failure" });
      const inst = world.installations.get(Number(um[1]));
      if (!inst || !user.installations.includes(Number(um[1]))) return json(404, { message: "Not Found" });
      const names = inst.repos.filter(userCanSee);
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = names.slice((page - 1) * perPage, page * perPage).map((n) => ghRepo(world.repos.get(n)!));
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (page * perPage < names.length) headers.link = `<https://api.github.com${path}?per_page=${perPage}&page=${page + 1}>; rel="next"`;
      return new Response(JSON.stringify({ total_count: names.length, repositories: slice }), { status: 200, headers });
    }
    if (path === "/user/emails") {
      if (!user) return json(401, { message: "Bad credentials" });
      return user.emails ? json(200, user.emails.map((email) => ({ email, verified: true, primary: false }))) : json(403, { message: "Resource not accessible by integration" });
    }
    um = path.match(/^\/repos\/([^/]+)\/([^/]+)$/);
    if (um && user && method === "GET") {
      if (world.failUserRepoCalls) return json(world.failUserRepoCalls, { message: "failure" });
      const fullName = `${decodeURIComponent(um[1]!)}/${decodeURIComponent(um[2]!)}`;
      return userCanSee(fullName) ? json(200, ghRepo(world.repos.get(fullName)!)) : json(404, { message: "Not Found" });
    }
    if (path === "/user/installations")
      return user
        ? json(200, {
            installations: user.installations.map((id) => {
              const inst = world.installations.get(id);
              return { id, account: inst ? { login: inst.account } : null, suspended_at: inst?.suspended ? "2026-01-01T00:00:00Z" : null };
            }),
          })
        : json(401, {});
    if (path === "/user")
      return user ? json(200, { id: user.id, login: user.login, email: user.publicEmail ?? null }) : json(401, {});

    // App-level endpoints (App JWT).
    if (world.rejectAppJwt && path.startsWith("/app")) return json(401, { message: "A JSON web token could not be decoded" });
    let m = path.match(/^\/app\/installations\/(\d+)(\/access_tokens)?$/);
    if (m) {
      const inst = world.installations.get(Number(m[1]));
      if (!inst) return json(404, { message: "Not Found" });
      if (m[2]) {
        if (inst.suspended) return json(403, { message: "suspended" });
        return json(201, {
          token: `ghs_inst_${m[1]}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      return json(200, {
        id: Number(m[1]),
        account: { login: inst.account, type: inst.type },
        repository_selection: "selected",
        suspended_at: inst.suspended ? "2026-01-01T00:00:00Z" : null,
        permissions: world.permissions,
      });
    }

    // Installation-token endpoints: only that installation's repositories exist.
    const installationId = token?.startsWith("ghs_inst_") ? Number(token.slice(9)) : null;
    const inst = installationId === null ? undefined : world.installations.get(installationId);
    if (!inst) return json(401, { message: "Bad credentials" });
    const visible = (fullName: string) =>
      inst.repos.includes(fullName) ? world.repos.get(fullName) : undefined;

    if (path === "/installation/repositories") {
      const repos = inst.repos.map((n) => world.repos.get(n)!).map(ghRepo);
      return json(200, { total_count: repos.length, repositories: repos });
    }
    m = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
    if (m) {
      if (world.failRepoCalls) return json(world.failRepoCalls, { message: "simulated failure" });
      const repo = visible(`${m[1]}/${m[2]}`);
      if (!repo) return json(404, { message: "Not Found" });
      const rest = m[3] ?? "";
      if (rest === "") return json(200, ghRepo(repo));
      if (rest === "/languages") return json(200, { TypeScript: 100 });
      if (rest === "/branches") {
        return json(
          200,
          world.branches.map((name) => ({
            name,
            protected: name === "main",
            commit: { sha: "c".repeat(40) },
          })),
        );
      }
      const head = (branch: string) => world.heads.get(branch) ?? (world.branches.includes(branch) ? INITIAL_SHA : null);
      const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (method !== "GET") world.writes.push({ method, path, body });
      if (rest.startsWith("/git/ref/heads/") && method === "GET") {
        const sha = head(decodeURIComponent(rest.slice("/git/ref/heads/".length)));
        return sha ? json(200, { object: { sha } }) : json(404, { message: "Not Found" });
      }
      if (rest.startsWith("/git/refs/heads/") && method === "PATCH") {
        world.heads.set(decodeURIComponent(rest.slice("/git/refs/heads/".length)), String(body.sha));
        return json(200, { object: { sha: body.sha } });
      }
      if (rest === "/git/refs" && method === "POST") {
        const name = String(body.ref).replace(/^refs\/heads\//, "");
        if (head(name)) return json(422, { message: "Reference already exists" });
        world.heads.set(name, String(body.sha));
        return json(201, { ref: body.ref, object: { sha: body.sha } });
      }
      const commitMatch = rest.match(/^\/git\/commits\/([0-9a-f]{40})$/);
      if (commitMatch && method === "GET") {
        const sha = commitMatch[1]!;
        if (sha === INITIAL_SHA) return json(200, { sha, tree: { sha: `tree-${sha}` } });
        const c = world.commits.get(sha);
        return c ? json(200, { sha, tree: { sha: c.tree } }) : json(404, { message: "Not Found" });
      }
      if (rest === "/git/trees" && method === "POST") {
        const base = String(body.base_tree);
        const files = { ...(base === `tree-${INITIAL_SHA}` ? repo.files : (world.trees.get(base) ?? {})) };
        for (const e of body.tree as { path: string; content?: string; sha?: null }[]) {
          if (e.sha === null) delete files[e.path];
          else files[e.path] = e.content ?? "";
        }
        const sha = `tree-${world.trees.size + 1}`;
        world.trees.set(sha, files);
        return json(201, { sha });
      }
      if (rest === "/git/commits" && method === "POST") {
        const sha = (world.commits.size + 1).toString(16).padStart(40, "d");
        world.commits.set(sha, { tree: String(body.tree), parents: body.parents as string[], message: String(body.message) });
        return json(201, { sha });
      }
      const filesAt = (sha: string): Record<string, string> | null => {
        if (sha === INITIAL_SHA) return repo.files;
        const c = world.commits.get(sha);
        return c ? (world.trees.get(c.tree) ?? (c.tree === `tree-${INITIAL_SHA}` ? repo.files : null)) : null;
      };
      const mergeabilityOf = (p: (typeof world.pulls)[number]) => {
        if (p.state !== "open") return { mergeable: null, state: null as string | null };
        const set = world.mergeability.get(p.number);
        if (set) return set;
        if (world.checkRuns.some((r) => r.status === "completed" && r.conclusion === "failure")) return { mergeable: true, state: "unstable" };
        if (world.requireApprovingReview) return { mergeable: true, state: "blocked" };
        return { mergeable: true, state: "clean" };
      };
      const ghPull = (p: (typeof world.pulls)[number]) => ({
        number: p.number,
        html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${p.number}`,
        state: p.state,
        draft: false,
        title: p.title,
        head: { ref: p.head, sha: p.merged ? (p.headSha ?? head(p.head)) : head(p.head) },
        base: { ref: p.base },
        mergeable: mergeabilityOf(p).mergeable,
        mergeable_state: mergeabilityOf(p).state,
        merged: p.merged,
        merged_at: p.merged ? "2026-03-02T00:00:00Z" : null,
        merge_commit_sha: p.mergeCommitSha,
        updated_at: null,
      });
      if (rest === "/pulls" && method === "POST") {
        if (world.failPulls) return json(world.failPulls, { message: "Validation Failed: simulated" });
        if (world.pulls.some((x) => x.state === "open" && x.head === String(body.head) && x.base === String(body.base))) {
          return json(422, { message: `Validation Failed: A pull request already exists for ${repo.owner}:${String(body.head)}.` });
        }
        const p = { number: 100 + world.pulls.length + 1, title: String(body.title), body: String(body.body), head: String(body.head), base: String(body.base), state: "open" as "open" | "closed", merged: false, mergeCommitSha: null as string | null, headSha: null as string | null };
        world.pulls.push(p);
        return json(201, ghPull(p));
      }
      if (rest === "/pulls" && method === "GET") {
        const headQ = url.searchParams.get("head")?.split(":").pop();
        const baseQ = url.searchParams.get("base");
        const state = url.searchParams.get("state") ?? "open";
        return json(200, world.pulls.filter((p) => (state === "all" || p.state === state) && (!headQ || p.head === headQ) && (!baseQ || p.base === baseQ)).map(ghPull));
      }
      const mergeMatch = rest.match(/^\/pulls\/(\d+)\/merge$/);
      if (mergeMatch && method === "PUT") {
        const p = world.pulls.find((x) => x.number === Number(mergeMatch[1]));
        if (!p) return json(404, { message: "Not Found" });
        if (world.failMerge) return json(world.failMerge, { message: "Server Error" });
        if (p.state !== "open" || p.merged) return json(405, { message: "Pull Request is not mergeable" });
        const methodName = String(body.merge_method ?? "merge") as "merge" | "squash" | "rebase";
        if (!world.mergeMethods[methodName]) return json(405, { message: `${methodName === "merge" ? "Merge commits are" : methodName === "squash" ? "Squash merges are" : "Rebase merges are"} not allowed on this repository.` });
        if (body.sha && body.sha !== head(p.head)) return json(409, { message: "Head branch was modified. Review and try the merge again." });
        const m = mergeabilityOf(p);
        if (m.state === "dirty" || m.mergeable === false) return json(405, { message: "Pull Request is not mergeable" });
        if (world.requireApprovingReview) return json(405, { message: "At least 1 approving review is required by reviewers with write access." });
        const headSha = head(p.head)!;
        const tree = world.commits.get(headSha)?.tree ?? `tree-${INITIAL_SHA}`;
        const mergeSha = (world.commits.size + 1).toString(16).padStart(40, "e");
        world.commits.set(mergeSha, { tree, parents: [head(p.base)!, headSha], message: String(body.commit_title ?? `Merge pull request #${p.number}`) });
        world.heads.set(p.base, mergeSha);
        Object.assign(p, { state: "closed", merged: true, mergeCommitSha: mergeSha, headSha });
        return json(200, { sha: mergeSha, merged: true, message: "Pull Request successfully merged" });
      }
      const compareMatch = rest.match(/^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/);
      if (compareMatch && method === "GET") {
        const before = filesAt(compareMatch[1]!);
        const after = filesAt(compareMatch[2]!);
        if (!before || !after) return json(404, { message: "Not Found" });
        return json(200, { files: compareFiles(before, after) });
      }
      const pullMatch = rest.match(/^\/pulls\/(\d+)$/);
      if (pullMatch) {
        const p = world.pulls.find((x) => x.number === Number(pullMatch[1]));
        if (!p) return json(404, { message: "Not Found" });
        if (method === "PATCH" && body.state === "closed") p.state = "closed";
        return json(200, ghPull(p));
      }
      if (/^\/commits\/[0-9a-f]{40}\/check-runs$/.test(rest)) return json(200, { total_count: world.checkRuns.length, check_runs: world.checkRuns });
      if (/^\/commits\/[0-9a-f]{40}\/status$/.test(rest)) return json(200, { state: "pending", statuses: [] });
      if (rest.startsWith("/git/trees/")) {
        // {tree_sha} is one path segment. A branch name with "/" (raw or %2F-encoded) isn't a
        // documented form, so the simulation refuses it: callers must resolve branches to SHAs.
        const treeRef = rest.slice("/git/trees/".length);
        if (treeRef.includes("/") || /%2f/i.test(treeRef)) return json(404, { message: "Not Found" });
        return json(200, {
          truncated: false,
          tree: Object.entries(repo.files).map(([p, c]) => ({
            path: p,
            type: "blob",
            size: c.length,
            sha: "b".repeat(40),
          })),
        });
      }
      if (rest.startsWith("/contents/")) {
        const filePath = decodeURIComponent(rest.slice("/contents/".length));
        // Reads at a commit created through the API see that commit's tree.
        const ref = url.searchParams.get("ref");
        const commit = ref ? world.commits.get(ref) : undefined;
        const content = commit ? world.trees.get(commit.tree)?.[filePath] : repo.files[filePath];
        if (content === undefined) return json(404, { message: "Not Found" });
        return json(200, {
          type: "file",
          path: filePath,
          sha: "b".repeat(40),
          size: content.length,
          encoding: "base64",
          content: Buffer.from(content).toString("base64"),
        });
      }
    }
    return json(404, { message: `Unmocked ${method} ${path}` });
  }) as typeof fetch;

  /** Where a branch points now (default: INITIAL_SHA for the listed branches). */
  const headOf = (branch: string) => world.heads.get(branch) ?? (world.branches.includes(branch) ? INITIAL_SHA : null);
  /** The files of a repository on a branch, as GitHub would serve them (follows commits made through the API). */
  const filesOn = (fullName: string, branch: string): Record<string, string> => {
    const repo = world.repos.get(fullName)!;
    const sha = headOf(branch);
    if (!sha || sha === INITIAL_SHA) return repo.files;
    const c = world.commits.get(sha);
    return (c && world.trees.get(c.tree)) ?? repo.files;
  };
  /** Someone pushes a commit to a branch on GitHub (changes the files and moves the branch). */
  const pushCommit = (fullName: string, branch: string, changes: Record<string, string | null>) => {
    const files = { ...filesOn(fullName, branch) };
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) delete files[p];
      else files[p] = c;
    }
    const tree = `tree-${world.trees.size + 1}`;
    world.trees.set(tree, files);
    const sha = (world.commits.size + 1).toString(16).padStart(40, "f");
    world.commits.set(sha, { tree, parents: [headOf(branch) ?? INITIAL_SHA], message: "pushed on GitHub" });
    world.heads.set(branch, sha);
    return sha;
  };

  /** A person merges the pull request on GitHub. */
  const mergeOnGitHub = (number: number) => {
    const p = world.pulls.find((x) => x.number === number)!;
    Object.assign(p, { state: "closed", merged: true, mergeCommitSha: "e".repeat(40) });
  };
  return { world, fetchImpl, mergeOnGitHub, headOf, filesOn, pushCommit };
}

/** GitHub compare API files: per-file status, line counts and the hunk text. */
function compareFiles(before: Record<string, string>, after: Record<string, string>) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const out: { filename: string; status: string; additions: number; deletions: number; patch?: string }[] = [];
  for (const p of paths) {
    const a = before[p];
    const b = after[p];
    if (a === b) continue;
    const patch = structuredPatch(p, p, a ?? "", b ?? "", "", "", { context: 3 });
    let additions = 0;
    let deletions = 0;
    const text: string[] = [];
    for (const h of patch.hunks) {
      text.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
      for (const line of h.lines) {
        if (line.startsWith("\\")) continue;
        if (line.startsWith("+")) additions++;
        else if (line.startsWith("-")) deletions++;
        text.push(line);
      }
    }
    out.push({ filename: p, status: a === undefined ? "added" : b === undefined ? "removed" : "modified", additions, deletions, patch: text.join("\n") });
  }
  return out;
}

export const INITIAL_SHA = "c".repeat(40);
