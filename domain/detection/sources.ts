import type { ProviderConnection, RepoRef, RepositoryProvider } from "@/domain/integrations/repository-provider";

/**
 * What the engine scans. Implementations: in-memory (tests), a local
 * directory (CLI, lib/detection/local-directory-source.ts) and a Git provider
 * branch via RepositoryProvider (server-side scans).
 */
export interface RepositoryFile {
  path: string;
  /** Bytes, when known before reading (lets the engine skip large files cheaply). */
  size: number | null;
}

export interface RepositorySource {
  listFiles(): Promise<RepositoryFile[]>;
  /** UTF-8 text, or null when unreadable/binary/too large. */
  readFile(path: string): Promise<string | null>;
  /** Commit being read, when the source knows it (Git providers). */
  revision?(): Promise<string | null>;
  /** Recent commit activity of the branch, when the source can tell. */
  activity?(since: Date): Promise<{ lastCommitAt: Date | null; commitsSince: number; truncated: boolean } | null>;
  /** True after listFiles() when the provider returned only part of a very large file tree. */
  listingTruncated?(): boolean;
}

export class InMemoryRepositorySource implements RepositorySource {
  /** `commit`: the revision to report, for tests that model a pinned commit. */
  constructor(
    private readonly files: Record<string, string>,
    private readonly commit: string | null = null,
  ) {}
  async revision() {
    return this.commit;
  }
  async listFiles() {
    return Object.entries(this.files).map(([path, content]) => ({ path, size: content.length }));
  }
  async readFile(path: string) {
    return this.files[path] ?? null;
  }
}

/** Reads a branch through a RepositoryProvider (e.g. GitHub) — server-side only. */
export class ProviderRepositorySource implements RepositorySource {
  constructor(
    private readonly provider: RepositoryProvider,
    private readonly connection: ProviderConnection,
    private readonly repo: RepoRef,
    private readonly branch: string,
    private readonly maxFileBytes = 1024 * 1024,
  ) {}

  private truncated = false;

  async listFiles() {
    const { entries, truncated } = await this.provider.listFiles(this.connection, this.repo, this.branch);
    this.truncated = truncated;
    return entries.filter((e) => e.type === "file").map((e) => ({ path: e.path, size: e.size }));
  }

  listingTruncated() {
    return this.truncated;
  }

  async readFile(path: string) {
    const file = await this.provider.readFile(this.connection, this.repo, path, this.branch, { maxBytes: this.maxFileBytes });
    return file?.content ?? null;
  }

  async revision() {
    return this.provider.resolveCommit ? this.provider.resolveCommit(this.connection, this.repo, this.branch) : null;
  }

  async activity(since: Date) {
    return this.provider.getRepositoryActivity ? this.provider.getRepositoryActivity(this.connection, this.repo, this.branch, since) : null;
  }
}
