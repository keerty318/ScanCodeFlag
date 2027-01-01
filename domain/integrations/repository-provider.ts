/**
 * Provider-agnostic contract for Git hosting integrations.
 *
 * Implementations run on the server only and hold credentials internally;
 * callers pass an opaque `ProviderConnection` (e.g. a GitHub App installation
 * id), never a token. GitHub is implemented in lib/integrations/github; GitLab
 * and Bitbucket implement the same interface in a later phase.
 */

export type ProviderId = "github" | "gitlab" | "bitbucket";

/** How the server authenticates to the provider for one organization. */
export type ProviderConnection =
  | { provider: "github"; installationId: string }
  /** GitLab: group access token or OAuth app grant, stored in Secret Manager by reference. */
  | { provider: "gitlab"; groupId: string; credentialRef: string }
  /** Bitbucket: workspace + OAuth consumer grant, stored in Secret Manager by reference. */
  | { provider: "bitbucket"; workspace: string; credentialRef: string };

export interface RepoRef {
  owner: string;
  name: string;
}

export interface ProviderRepository {
  externalId: string;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  defaultBranch: string;
  visibility: "public" | "private" | "internal";
  primaryLanguage: string | null;
  archived: boolean;
  description: string | null;
  updatedAt: string | null;
  /** Merge methods the repository allows (GitHub repository settings); undefined when not reported. */
  mergeMethods?: MergeMethod[];
}

export interface ProviderBranch {
  name: string;
  commitSha: string;
  protected: boolean;
}

export interface ProviderFile {
  path: string;
  sha: string;
  size: number;
  /** UTF-8 text; null when the file exceeded `maxBytes` or is binary. */
  content: string | null;
  truncated: boolean;
}

export interface ProviderTreeEntry {
  path: string;
  type: "file" | "directory";
  size: number | null;
  sha: string;
}

export interface FileChange {
  path: string;
  /** New UTF-8 content, or null to delete the file. */
  content: string | null;
}

export type PullRequestState = "open" | "closed" | "merged";

export interface ProviderPullRequest {
  number: number;
  url: string;
  state: PullRequestState;
  draft: boolean;
  title: string;
  headBranch: string;
  baseBranch: string;
  mergeable: boolean | null;
  updatedAt: string | null;
  /** Commit the PR head points to (the code that would be merged). */
  headSha?: string | null;
  /** GitHub's mergeable_state: clean, blocked, behind, dirty, unstable, has_hooks, draft or unknown. */
  mergeableState?: string | null;
  /** Set once merged. */
  mergeCommitSha?: string | null;
}

export type MergeMethod = "merge" | "squash" | "rebase";

export interface ProviderInstallation {
  installationId: string;
  accountLogin: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspended: boolean;
  /** Permissions granted to the App installation, e.g. { contents: "write", pull_requests: "write" }. */
  permissions?: Record<string, string>;
}

/** One file of a committed change, as the provider computes it. */
export interface ProviderChangedFile {
  path: string;
  status: "added" | "modified" | "removed" | "renamed" | "other";
  additions: number;
  deletions: number;
  /** Unified diff hunk text (absent for binary or very large files). */
  patch: string | null;
}

export interface PageResult<T> {
  items: T[];
  /** Pass back to fetch the next page; null when done. */
  nextPage: number | null;
  totalCount?: number;
}

export interface RepositoryProvider {
  readonly id: ProviderId;

  /** Metadata about the connection itself (account, selection, suspension). */
  getInstallation(connection: ProviderConnection): Promise<ProviderInstallation>;

  /** Repositories the connection can access (what the user may connect). */
  listRepositories(connection: ProviderConnection, page?: number): Promise<PageResult<ProviderRepository>>;

  /** Verifies access and returns metadata; throws ProviderNotFoundError if inaccessible. */
  getRepository(connection: ProviderConnection, repo: RepoRef): Promise<ProviderRepository>;

  listBranches(connection: ProviderConnection, repo: RepoRef, page?: number): Promise<PageResult<ProviderBranch>>;

  /** Bytes of code per language. */
  detectLanguages(connection: ProviderConnection, repo: RepoRef): Promise<Record<string, number>>;

  /**
   * Commit SHA a branch currently points to (a full SHA is returned as is).
   * Scans pin every read to this commit. Optional: sources without it scan the branch.
   */
  resolveCommit?(connection: ProviderConnection, repo: RepoRef, ref: string): Promise<string>;

  /**
   * Commit activity of a branch: the date of the commit `ref` points to and
   * how many commits landed since `since` (counted up to 100). Optional.
   */
  getRepositoryActivity?(
    connection: ProviderConnection,
    repo: RepoRef,
    ref: string,
    since: Date,
  ): Promise<{ lastCommitAt: Date | null; commitsSince: number; truncated: boolean }>;

  /** Recursive file listing of a branch. `truncated` when the provider limits the tree size. */
  listFiles(connection: ProviderConnection, repo: RepoRef, branch: string): Promise<{ entries: ProviderTreeEntry[]; truncated: boolean }>;

  /** Reads one file; null when it doesn't exist. */
  readFile(
    connection: ProviderConnection,
    repo: RepoRef,
    path: string,
    ref: string,
    options?: { maxBytes?: number },
  ): Promise<ProviderFile | null>;

  /**
   * Creates a branch at `fromSha` when given (an exact, verified commit), otherwise
   * at the current head of `fromBranch`.
   */
  createBranch(connection: ProviderConnection, repo: RepoRef, input: { name: string; fromBranch: string; fromSha?: string }): Promise<ProviderBranch>;

  /** Creates one commit on an existing branch containing all changes. */
  commitChanges(
    connection: ProviderConnection,
    repo: RepoRef,
    input: { branch: string; message: string; changes: FileChange[] },
  ): Promise<{ commitSha: string }>;

  /**
   * Opens a pull request. Callers must only invoke this after an explicit,
   * recorded human approval (see PullRequestService); nothing calls it automatically.
   */
  createPullRequest(
    connection: ProviderConnection,
    repo: RepoRef,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<ProviderPullRequest>;

  getPullRequest(connection: ProviderConnection, repo: RepoRef, number: number): Promise<ProviderPullRequest>;

  /** The open pull request from `head` into `base`, if one exists (makes PR creation retry-safe). */
  findOpenPullRequest?(connection: ProviderConnection, repo: RepoRef, input: { head: string; base: string }): Promise<ProviderPullRequest | null>;

  /**
   * Merges only if the head is still `sha` (the provider refuses otherwise).
   * Branch protection, required reviews and checks are enforced by the
   * provider; nothing here can bypass them. Callers must have a recorded,
   * explicit human acceptance (PullRequestService.accept).
   */
  mergePullRequest?(
    connection: ProviderConnection,
    repo: RepoRef,
    number: number,
    input: { sha: string; method: MergeMethod; commitTitle?: string },
  ): Promise<{ merged: boolean; sha: string | null; message: string | null }>;

  /** Closes without merging. Nothing is pushed or reverted. */
  closePullRequest?(connection: ProviderConnection, repo: RepoRef, number: number): Promise<ProviderPullRequest>;

  /**
   * Results of the CI checks the provider ran for a commit (GitHub check runs and
   * commit statuses). Read-only; ScanCodeFlag never runs repository code itself.
   */
  getCommitChecks?(connection: ProviderConnection, repo: RepoRef, sha: string): Promise<ProviderCommitChecks>;

  /** The change between two commits, per file with line counts (GitHub compare API). Read-only. */
  compareCommits?(connection: ProviderConnection, repo: RepoRef, base: string, head: string): Promise<{ files: ProviderChangedFile[]; additions: number; deletions: number }>;
}

export interface ProviderCommitChecks {
  /** none = no checks are configured or reported for this commit. */
  state: "success" | "failure" | "pending" | "none";
  total: number;
  passed: number;
  failed: number;
  pending: number;
  /** Up to 20 individual checks (failed and pending first). */
  runs: { name: string; status: "passed" | "failed" | "pending" | "skipped"; url: string | null }[];
  /** Every reported check by name (for required-check policies); not persisted. */
  byName?: Record<string, "passed" | "failed" | "pending" | "skipped">;
}

// ---------- errors (provider-agnostic) ----------

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export class ProviderNotFoundError extends ProviderError {
  constructor(message = "Not found or not accessible to this installation.") {
    super(message, 404);
    this.name = "ProviderNotFoundError";
  }
}

export class ProviderAuthError extends ProviderError {
  constructor(message = "The integration's credentials are invalid or were revoked.") {
    super(message, 401);
    this.name = "ProviderAuthError";
  }
}

export class ProviderPermissionError extends ProviderError {
  constructor(message = "The integration lacks permission for this operation.") {
    super(message, 403);
    this.name = "ProviderPermissionError";
  }
}

export class ProviderRateLimitError extends ProviderError {
  constructor(readonly resetAt: Date | null) {
    super(
      resetAt
        ? `Rate limit reached. Try again after ${resetAt.toISOString()}.`
        : "Rate limit reached. Try again shortly.",
      429,
    );
    this.name = "ProviderRateLimitError";
  }
}

export class ProviderValidationError extends ProviderError {
  constructor(message: string) {
    super(message, 422);
    this.name = "ProviderValidationError";
  }
}

export class ProviderNotConfiguredError extends ProviderError {
  constructor(message: string) {
    super(message, null);
    this.name = "ProviderNotConfiguredError";
  }
}


/** Combines individual CI results into one state (any failure → failure, then pending, else success). */
const RUN_ORDER = { failed: 0, pending: 1, passed: 2, skipped: 3 } as const;

export function summarizeChecks(runs: ProviderCommitChecks["runs"]): ProviderCommitChecks {
  const count = (s: ProviderCommitChecks["runs"][number]["status"]) => runs.filter((r) => r.status === s).length;
  const passed = count("passed");
  const failed = count("failed");
  const pending = count("pending");
  const state: ProviderCommitChecks["state"] = runs.length === 0 ? "none" : failed ? "failure" : pending ? "pending" : "success";
  return {
    state,
    total: runs.length,
    passed,
    failed,
    pending,
    runs: [...runs]
      .sort((a, b) => RUN_ORDER[a.status] - RUN_ORDER[b.status])
      .slice(0, 20)
      .map((r) => ({ name: r.name.slice(0, 200), status: r.status, url: r.url && /^https:\/\//.test(r.url) ? r.url.slice(0, 500) : null })),
    // A check reported several times (re-runs) counts by its worst result.
    byName: runs.reduce<Record<string, ProviderCommitChecks["runs"][number]["status"]>>((acc, r) => {
      const prev = acc[r.name];
      acc[r.name] = prev && RUN_ORDER[prev] < RUN_ORDER[r.status] ? prev : r.status;
      return acc;
    }, {}),
  };
}
