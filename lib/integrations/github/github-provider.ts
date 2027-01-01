import "server-only";
import {
  ProviderError,
  ProviderNotFoundError,
  ProviderValidationError,
  summarizeChecks,
  type FileChange,
  type PageResult,
  type ProviderBranch,
  type ProviderCommitChecks,
  type ProviderConnection,
  type ProviderFile,
  type ProviderInstallation,
  type ProviderPullRequest,
  type ProviderRepository,
  type ProviderTreeEntry,
  type RepoRef,
  type MergeMethod,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import { isValidBranchName } from "@/domain/models/common";
import { GitHubClient, encodePath } from "@/lib/integrations/github/api-client";
import type { GitHubAppAuth } from "@/lib/integrations/github/app-auth";

// ---------- GitHub API shapes (only the fields we read) ----------

export interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  html_url: string;
  default_branch: string;
  private: boolean;
  visibility?: string;
  language: string | null;
  archived: boolean;
  description: string | null;
  updated_at: string | null;
  /** Repository merge settings (reported to tokens with push access). */
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
}
interface GhBranch {
  name: string;
  commit: { sha: string };
  protected: boolean;
}
interface GhContent {
  type: "file" | "dir" | "symlink" | "submodule";
  path: string;
  sha: string;
  size: number;
  encoding?: string;
  content?: string;
}
interface GhPull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  merged?: boolean;
  draft?: boolean;
  title: string;
  head: { ref: string; sha?: string };
  base: { ref: string };
  mergeable?: boolean | null;
  mergeable_state?: string;
  merge_commit_sha?: string | null;
  updated_at: string | null;
}
interface GhInstallation {
  id: number;
  account: { login: string; type: string } | null;
  repository_selection: "all" | "selected";
  suspended_at: string | null;
  permissions?: Record<string, string>;
}
interface GhCompare {
  files?: { filename: string; status: string; additions: number; deletions: number; patch?: string }[];
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

const MODE_FILE = "100644";
/** Cap on per-directory requests when a recursive listing was truncated. */
const MAX_TREE_REQUESTS = 3000;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "vendor", "dist", "build", ".next", "__pycache__", ".venv", "venv", "site-packages", "coverage"]);

export function toRepository(r: GhRepo): ProviderRepository {
  return {
    externalId: String(r.id),
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    url: r.html_url,
    defaultBranch: r.default_branch,
    visibility: r.visibility === "internal" ? "internal" : r.private ? "private" : "public",
    primaryLanguage: r.language,
    archived: r.archived,
    description: r.description,
    updatedAt: r.updated_at,
    ...(r.allow_merge_commit === undefined && r.allow_squash_merge === undefined && r.allow_rebase_merge === undefined
      ? {}
      : {
          mergeMethods: [
            ...(r.allow_merge_commit ? (["merge"] as const) : []),
            ...(r.allow_squash_merge ? (["squash"] as const) : []),
            ...(r.allow_rebase_merge ? (["rebase"] as const) : []),
          ],
        }),
  };
}

function toPullRequest(p: GhPull): ProviderPullRequest {
  return {
    number: p.number,
    url: p.html_url,
    state: p.merged_at || p.merged ? "merged" : p.state,
    draft: p.draft ?? false,
    title: p.title,
    headBranch: p.head.ref,
    baseBranch: p.base.ref,
    mergeable: p.mergeable ?? null,
    updatedAt: p.updated_at,
    headSha: p.head.sha ?? null,
    mergeableState: p.mergeable_state ?? null,
    // GitHub fills merge_commit_sha with a test-merge commit before merging; only trust it once merged.
    mergeCommitSha: p.merged_at || p.merged ? (p.merge_commit_sha ?? null) : null,
  };
}

/** Heuristic: NUL bytes in the first 8 KB mean binary. */
function decodeText(buffer: Buffer): string | null {
  if (buffer.subarray(0, 8192).includes(0)) return null;
  return buffer.toString("utf8");
}

function repoPath(repo: RepoRef): string {
  if (!/^[A-Za-z0-9._-]+$/.test(repo.owner) || !/^[A-Za-z0-9._-]+$/.test(repo.name)) {
    throw new ProviderValidationError("Invalid repository owner or name.");
  }
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

function assertBranch(name: string): void {
  if (!isValidBranchName(name)) throw new ProviderValidationError(`Invalid branch name: ${name}`);
}

export interface GitHubProviderOptions {
  apiUrl: string;
  auth: GitHubAppAuth;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * GitHub implementation of RepositoryProvider using GitHub App installation
 * tokens. All operations run server-side; tokens never leave this module.
 */
export class GitHubRepositoryProvider implements RepositoryProvider {
  readonly id = "github" as const;

  constructor(private readonly options: GitHubProviderOptions) {}

  private installationId(connection: ProviderConnection): string {
    if (connection.provider !== "github") throw new ProviderError("Not a GitHub connection");
    return connection.installationId;
  }

  /** Client authenticated as the installation (repository operations). */
  private client(connection: ProviderConnection): GitHubClient {
    const installationId = this.installationId(connection);
    return new GitHubClient({
      baseUrl: this.options.apiUrl,
      getToken: () => this.options.auth.installationToken(installationId),
      onUnauthorized: () => this.options.auth.invalidate(installationId),
      fetchImpl: this.options.fetchImpl,
      sleep: this.options.sleep,
    });
  }

  /** Client authenticated as the App itself (installation metadata). */
  private appClient(): GitHubClient {
    return new GitHubClient({
      baseUrl: this.options.apiUrl,
      getToken: async () => this.options.auth.appJwt(),
      fetchImpl: this.options.fetchImpl,
      sleep: this.options.sleep,
    });
  }

  async getInstallation(connection: ProviderConnection): Promise<ProviderInstallation> {
    const id = this.installationId(connection);
    const inst = await this.appClient().get<GhInstallation>(`/app/installations/${encodeURIComponent(id)}`);
    return {
      installationId: String(inst.id),
      accountLogin: inst.account?.login ?? "unknown",
      accountType: inst.account?.type === "Organization" ? "Organization" : "User",
      repositorySelection: inst.repository_selection,
      suspended: inst.suspended_at !== null,
      ...(inst.permissions ? { permissions: inst.permissions } : {}),
    };
  }

  async listRepositories(connection: ProviderConnection, page = 1): Promise<PageResult<ProviderRepository>> {
    const { data, nextPage } = await this.client(connection).page<{ total_count: number; repositories: GhRepo[] }>(
      "/installation/repositories",
      page,
    );
    return { items: data.repositories.map(toRepository), nextPage, totalCount: data.total_count };
  }

  async getRepository(connection: ProviderConnection, repo: RepoRef): Promise<ProviderRepository> {
    return toRepository(await this.client(connection).get<GhRepo>(repoPath(repo)));
  }

  async listBranches(connection: ProviderConnection, repo: RepoRef, page = 1): Promise<PageResult<ProviderBranch>> {
    const { data, nextPage } = await this.client(connection).page<GhBranch[]>(`${repoPath(repo)}/branches`, page);
    return {
      items: data.map((b) => ({ name: b.name, commitSha: b.commit.sha, protected: b.protected })),
      nextPage,
    };
  }

  async detectLanguages(connection: ProviderConnection, repo: RepoRef): Promise<Record<string, number>> {
    return this.client(connection).get<Record<string, number>>(`${repoPath(repo)}/languages`);
  }

  async resolveCommit(connection: ProviderConnection, repo: RepoRef, ref: string): Promise<string> {
    if (/^[0-9a-f]{40}$/.test(ref)) return ref;
    assertBranch(ref);
    const head = await this.client(connection).get<{ object: { sha: string } }>(`${repoPath(repo)}/git/ref/heads/${encodePath(ref)}`);
    return head.object.sha;
  }

  async getRepositoryActivity(connection: ProviderConnection, repo: RepoRef, ref: string, since: Date) {
    const client = this.client(connection);
    // By SHA: a branch name with "/" can't be one path segment of /commits/{ref}.
    const sha = await this.resolveCommit(connection, repo, ref);
    const head = await client.get<{ commit: { committer: { date: string } | null } }>(`${repoPath(repo)}/commits/${sha}`);
    const recent = await client.page<{ sha: string }[]>(`${repoPath(repo)}/commits`, 1, 100, { sha, since: since.toISOString() });
    const date = head.commit.committer?.date;
    return { lastCommitAt: date ? new Date(date) : null, commitsSince: recent.data.length, truncated: recent.nextPage !== null };
  }

  async listFiles(connection: ProviderConnection, repo: RepoRef, branch: string) {
    // Resolve to a commit first: /git/trees/{tree_sha} takes one path segment, so a branch
    // name with "/" (feature/x) must never be sent there, encoded or not.
    const commitSha = await this.resolveCommit(connection, repo, branch);
    const tree = await this.client(connection).get<{
      tree: { path: string; type: "blob" | "tree" | "commit"; size?: number; sha: string }[];
      truncated: boolean;
    }>(`${repoPath(repo)}/git/trees/${commitSha}`, { query: { recursive: 1 } });
    const toEntry = (e: { path: string; type: string; size?: number; sha: string }, prefix = ""): ProviderTreeEntry => ({
      path: prefix + e.path,
      type: e.type === "tree" ? "directory" : "file",
      size: e.size ?? null,
      sha: e.sha,
    });
    if (!tree.truncated) return { entries: tree.tree.filter((e) => e.type !== "commit").map((e) => toEntry(e)), truncated: false };

    // GitHub cut the recursive listing off (very large repository): walk directories one level at a
    // time. Dependency and build directories aren't descended into (they aren't analysed anyway).
    const client = this.client(connection);
    const entries: ProviderTreeEntry[] = [];
    const queue: { ref: string; prefix: string }[] = [{ ref: commitSha, prefix: "" }];
    let requests = 0;
    let truncated = false;
    while (queue.length) {
      if (requests >= MAX_TREE_REQUESTS) {
        truncated = true;
        break;
      }
      const next = queue.shift()!;
      requests++;
      const level = await client.get<{ tree: { path: string; type: "blob" | "tree" | "commit"; size?: number; sha: string }[]; truncated: boolean }>(
        `${repoPath(repo)}/git/trees/${encodeURIComponent(next.ref)}`,
      );
      if (level.truncated) truncated = true; // a single directory beyond GitHub's limit
      for (const e of level.tree) {
        if (e.type === "commit") continue;
        entries.push(toEntry(e, next.prefix));
        if (e.type === "tree" && !SKIPPED_DIRECTORIES.has(e.path)) queue.push({ ref: e.sha, prefix: `${next.prefix}${e.path}/` });
      }
    }
    return { entries, truncated };
  }

  async readFile(
    connection: ProviderConnection,
    repo: RepoRef,
    path: string,
    ref: string,
    options: { maxBytes?: number } = {},
  ): Promise<ProviderFile | null> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
    const client = this.client(connection);
    let item: GhContent | GhContent[];
    try {
      item = await client.get<GhContent | GhContent[]>(`${repoPath(repo)}/contents/${encodePath(path)}`, {
        query: { ref },
      });
    } catch (error) {
      if (error instanceof ProviderNotFoundError) return null;
      throw error;
    }
    if (Array.isArray(item) || item.type !== "file") {
      throw new ProviderValidationError(`${path} is not a file.`);
    }
    if (item.size > maxBytes) {
      return { path: item.path, sha: item.sha, size: item.size, content: null, truncated: true };
    }
    let base64 = item.encoding === "base64" ? item.content : undefined;
    // The contents API omits content for files over 1 MB; fall back to the blob API.
    // An empty file legitimately has empty content.
    if (base64 === undefined || (!base64 && item.size > 0)) {
      const blob = await client.get<{ content: string; encoding: string }>(
        `${repoPath(repo)}/git/blobs/${encodeURIComponent(item.sha)}`,
      );
      base64 = blob.content;
    }
    const content = decodeText(Buffer.from(base64.replace(/\n/g, ""), "base64"));
    return { path: item.path, sha: item.sha, size: item.size, content, truncated: false };
  }

  async createBranch(connection: ProviderConnection, repo: RepoRef, input: { name: string; fromBranch: string; fromSha?: string }) {
    assertBranch(input.name);
    assertBranch(input.fromBranch);
    const client = this.client(connection);
    let sha: string;
    if (input.fromSha) {
      if (!/^[0-9a-f]{40}$/.test(input.fromSha)) throw new ProviderValidationError("A full commit SHA is required.");
      // Confirms the commit exists in this repository before pointing a branch at it.
      sha = (await client.get<{ sha: string }>(`${repoPath(repo)}/git/commits/${input.fromSha}`)).sha;
    } else {
      sha = (await client.get<{ object: { sha: string } }>(`${repoPath(repo)}/git/ref/heads/${encodePath(input.fromBranch)}`)).object.sha;
    }
    await client.post(`${repoPath(repo)}/git/refs`, { ref: `refs/heads/${input.name}`, sha });
    return { name: input.name, commitSha: sha, protected: false };
  }

  /**
   * One commit via the Git Data API: read branch head → create tree (inline
   * contents; `sha: null` deletes) → create commit → fast-forward the ref.
   * The ref update is not forced, so concurrent pushes fail instead of being overwritten.
   */
  async commitChanges(
    connection: ProviderConnection,
    repo: RepoRef,
    input: { branch: string; message: string; changes: FileChange[] },
  ) {
    assertBranch(input.branch);
    if (!input.changes.length) throw new ProviderValidationError("No changes to commit.");
    if (!input.message.trim()) throw new ProviderValidationError("A commit message is required.");
    const client = this.client(connection);
    const base = repoPath(repo);

    const ref = await client.get<{ object: { sha: string } }>(`${base}/git/ref/heads/${encodePath(input.branch)}`);
    const parent = await client.get<{ sha: string; tree: { sha: string } }>(`${base}/git/commits/${ref.object.sha}`);
    const tree = await client.post<{ sha: string }>(`${base}/git/trees`, {
      base_tree: parent.tree.sha,
      tree: input.changes.map((c) =>
        c.content === null
          ? { path: c.path, mode: MODE_FILE, type: "blob", sha: null }
          : { path: c.path, mode: MODE_FILE, type: "blob", content: c.content },
      ),
    });
    // Same tree as the parent: the branch already has these contents. Never create an empty commit.
    if (tree.sha === parent.tree.sha) throw new ProviderValidationError("The branch already contains these changes; nothing to commit.");
    const commit = await client.post<{ sha: string }>(`${base}/git/commits`, {
      message: input.message,
      tree: tree.sha,
      parents: [parent.sha],
    });
    await client.patch(`${base}/git/refs/heads/${encodePath(input.branch)}`, { sha: commit.sha, force: false });
    return { commitSha: commit.sha };
  }

  async createPullRequest(
    connection: ProviderConnection,
    repo: RepoRef,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<ProviderPullRequest> {
    assertBranch(input.head);
    assertBranch(input.base);
    const pull = await this.client(connection).post<GhPull>(`${repoPath(repo)}/pulls`, {
      title: input.title,
      body: input.body,
      head: input.head,
      base: input.base,
      draft: input.draft ?? false,
      maintainer_can_modify: true,
    });
    return toPullRequest(pull);
  }

  async mergePullRequest(connection: ProviderConnection, repo: RepoRef, number: number, input: { sha: string; method: MergeMethod; commitTitle?: string }) {
    if (!/^[0-9a-f]{40}$/.test(input.sha)) throw new ProviderValidationError("A full head commit SHA is required to merge.");
    const result = await this.client(connection).put<{ merged: boolean; sha?: string; message?: string }>(
      `${repoPath(repo)}/pulls/${number}/merge`,
      { sha: input.sha, merge_method: input.method, ...(input.commitTitle ? { commit_title: input.commitTitle } : {}) },
    );
    return { merged: result.merged === true, sha: result.sha ?? null, message: result.message ?? null };
  }

  async closePullRequest(connection: ProviderConnection, repo: RepoRef, number: number): Promise<ProviderPullRequest> {
    return toPullRequest(await this.client(connection).patch<GhPull>(`${repoPath(repo)}/pulls/${number}`, { state: "closed" }));
  }

  async getCommitChecks(connection: ProviderConnection, repo: RepoRef, sha: string): Promise<ProviderCommitChecks> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ProviderValidationError("A full commit SHA is required.");
    const client = this.client(connection);
    const [checkRuns, statuses] = await Promise.all([
      client.get<{ check_runs: { name: string; status: string; conclusion: string | null; html_url: string | null }[] }>(`${repoPath(repo)}/commits/${sha}/check-runs`, { query: { per_page: 100 } }),
      client.get<{ statuses: { context: string; state: string; target_url: string | null }[] }>(`${repoPath(repo)}/commits/${sha}/status`),
    ]);
    return summarizeChecks([
      ...checkRuns.check_runs.map((r) => ({
        name: r.name,
        url: r.html_url,
        status: r.status !== "completed" ? ("pending" as const) : r.conclusion === "success" ? ("passed" as const) : r.conclusion === "skipped" || r.conclusion === "neutral" ? ("skipped" as const) : ("failed" as const),
      })),
      ...statuses.statuses.map((s) => ({
        name: s.context,
        url: s.target_url,
        status: s.state === "success" ? ("passed" as const) : s.state === "pending" ? ("pending" as const) : ("failed" as const),
      })),
    ]);
  }

  async findOpenPullRequest(connection: ProviderConnection, repo: RepoRef, input: { head: string; base: string }): Promise<ProviderPullRequest | null> {
    assertBranch(input.head);
    assertBranch(input.base);
    const pulls = await this.client(connection).get<GhPull[]>(`${repoPath(repo)}/pulls`, {
      query: { state: "open", head: `${repo.owner}:${input.head}`, base: input.base, per_page: 5 },
    });
    const match = pulls.find((p) => p.head.ref === input.head && p.base.ref === input.base);
    return match ? toPullRequest(match) : null;
  }

  async compareCommits(connection: ProviderConnection, repo: RepoRef, base: string, head: string) {
    if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head)) throw new ProviderValidationError("Full commit SHAs are required to compare.");
    const result = await this.client(connection).get<GhCompare>(`${repoPath(repo)}/compare/${base}...${head}`);
    const files = (result.files ?? []).map((f) => ({
      path: f.filename,
      status: (["added", "modified", "removed", "renamed"] as const).find((s) => s === f.status) ?? ("other" as const),
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch ?? null,
    }));
    return { files, additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
  }

  async getPullRequest(connection: ProviderConnection, repo: RepoRef, number: number): Promise<ProviderPullRequest> {
    if (!Number.isInteger(number) || number < 1) throw new ProviderValidationError("Invalid pull request number.");
    return toPullRequest(await this.client(connection).get<GhPull>(`${repoPath(repo)}/pulls/${number}`));
  }
}
