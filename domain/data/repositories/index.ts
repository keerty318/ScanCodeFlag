import type { SortDirection } from "@/domain/data/query-shapes";
import type { DataStore, ReadOps } from "@/domain/data/store";
import type {
  CommentTargetType,
  FindingClassification,
  FindingStatus,
  FindingType,
  FlagClassification,
  FlagStatus,
  PullRequestStatus,
  RiskLevel,
  ScanStatus,
  UsageImportStatus,
} from "@/domain/models";
import { flagIdForKey } from "@/domain/data/ids";
import { OrgCollectionRepository } from "@/domain/data/repositories/base";

export { OrgCollectionRepository, UnsupportedQueryError, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "@/domain/data/repositories/base";
export { SettingsRepository } from "@/domain/data/repositories/settings";
export { stageAuditLog } from "@/domain/data/repositories/audit";

interface PageOptions {
  limit?: number;
  cursor?: string | null;
}

// ---------- members ----------

export class MembersRepository extends OrgCollectionRepository<"members"> {
  constructor(store: DataStore) {
    super(store, "members");
  }

  async listAdmins(organizationId: string, reader: ReadOps = this.store) {
    return reader.query(this.collection(organizationId), { where: [{ field: "role", op: "==", value: "admin" }] });
  }
}

// ---------- repositories ----------

export type RepositorySort = "name" | "newest";

export class RepositoriesRepository extends OrgCollectionRepository<"repositories"> {
  constructor(store: DataStore) {
    super(store, "repositories");
  }

  listFiltered(
    organizationId: string,
    filter: { status?: "active" | "archived" | "disconnected"; provider?: string } = {},
    sort: RepositorySort = "name",
    page: PageOptions = {},
  ) {
    return this.list(organizationId, {
      equals: { status: filter.status, provider: filter.provider },
      sort: sort === "name" ? { field: "fullName", direction: "asc" } : { field: "createdAt", direction: "desc" },
      ...page,
    });
  }
}

// ---------- scans ----------

export class ScansRepository extends OrgCollectionRepository<"scans"> {
  constructor(store: DataStore) {
    super(store, "scans");
  }

  listFiltered(
    organizationId: string,
    filter: { status?: ScanStatus; repositoryId?: string; branch?: string } = {},
    page: PageOptions = {},
  ) {
    if (filter.branch && !filter.repositoryId) throw new Error("Filtering scans by branch requires a repository");
    return this.list(organizationId, {
      equals: { status: filter.status, repositoryId: filter.repositoryId, branch: filter.branch },
      sort: { field: "createdAt", direction: "desc" },
      ...page,
    });
  }

  async latestForRepository(organizationId: string, repositoryId: string) {
    const page = await this.listFiltered(organizationId, { repositoryId }, { limit: 1 });
    return page.items[0] ?? null;
  }
}

// ---------- flags ----------

export type FlagSort = "score" | "lastUsage" | "newest";
const FLAG_SORTS: Record<FlagSort, { field: string; direction: SortDirection }> = {
  score: { field: "score", direction: "desc" },
  lastUsage: { field: "lastUsageDate", direction: "asc" },
  newest: { field: "createdAt", direction: "desc" },
};

/** One facet at a time (matches the index catalog), optionally combined with status. */
export type FlagFilter = { status?: FlagStatus } & (
  | { classification: FlagClassification }
  | { risk: RiskLevel }
  | { repositoryId: string }
  | { environment: string }
  | { branch: string }
  | Record<never, never>
);

export class FlagsRepository extends OrgCollectionRepository<"flags"> {
  constructor(store: DataStore) {
    super(store, "flags");
  }

  getByKey(organizationId: string, key: string, reader: ReadOps = this.store) {
    return this.get(organizationId, flagIdForKey(key), reader);
  }

  listFiltered(organizationId: string, filter: FlagFilter = {}, sort: FlagSort = "score", page: PageOptions = {}) {
    const f = filter as Partial<Record<"classification" | "risk" | "repositoryId" | "environment" | "branch", string>> & {
      status?: FlagStatus;
    };
    const contains = f.repositoryId
      ? { field: "repositoryIds", value: f.repositoryId }
      : f.environment
        ? { field: "environments", value: f.environment }
        : f.branch
          ? { field: "branches", value: f.branch }
          : undefined;
    return this.list(organizationId, {
      equals: { status: f.status, classification: f.classification, risk: f.risk },
      contains,
      sort: FLAG_SORTS[sort],
      ...page,
    });
  }
}

// ---------- findings ----------

export type FindingSort = "score" | "newest" | "lastUsage";
const FINDING_SORTS: Record<FindingSort, { field: string; direction: SortDirection }> = {
  score: { field: "score", direction: "desc" },
  newest: { field: "createdAt", direction: "desc" },
  lastUsage: { field: "lastUsageDate", direction: "asc" },
};

export type FindingFilter = { status?: FindingStatus } & (
  | { classification: FindingClassification }
  | { risk: RiskLevel }
  | { type: FindingType }
  | { flagId: string }
  | { repositoryId: string; branch?: string }
  | { environment: string }
  | Record<never, never>
);

export class FindingsRepository extends OrgCollectionRepository<"findings"> {
  constructor(store: DataStore) {
    super(store, "findings");
  }

  listFiltered(
    organizationId: string,
    filter: FindingFilter = {},
    sort: FindingSort = "score",
    page: PageOptions = {},
  ) {
    return this.list(organizationId, { equals: { ...filter }, sort: FINDING_SORTS[sort], ...page });
  }
}

// ---------- usage imports ----------

export class UsageImportsRepository extends OrgCollectionRepository<"usageImports"> {
  constructor(store: DataStore) {
    super(store, "usageImports");
  }

  listFiltered(
    organizationId: string,
    filter: { status?: UsageImportStatus } & ({ format: string } | { uploadedBy: string } | Record<never, never>) = {},
    page: PageOptions = {},
  ) {
    return this.list(organizationId, {
      equals: { ...filter },
      sort: { field: "createdAt", direction: "desc" },
      ...page,
    });
  }
}

// ---------- pull requests ----------

export class PullRequestsRepository extends OrgCollectionRepository<"pullRequests"> {
  constructor(store: DataStore) {
    super(store, "pullRequests");
  }

  listFiltered(
    organizationId: string,
    filter: { status?: PullRequestStatus } & ({ repositoryId: string } | { flagId: string } | Record<never, never>) = {},
    page: PageOptions = {},
  ) {
    return this.list(organizationId, {
      equals: { ...filter },
      sort: { field: "createdAt", direction: "desc" },
      ...page,
    });
  }

  /** ScanCodeFlag PRs with this provider number in a repository (webhook lookups). */
  async findByNumber(organizationId: string, repositoryId: string, externalNumber: number) {
    return (await this.list(organizationId, { equals: { repositoryId, externalNumber }, limit: 10 })).items;
  }
}

// ---------- patches ----------

export class PatchesRepository extends OrgCollectionRepository<"patches"> {
  constructor(store: DataStore) {
    super(store, "patches");
  }

  listForFinding(organizationId: string, findingId: string, page: PageOptions = {}) {
    return this.list(organizationId, { equals: { findingId }, sort: { field: "createdAt", direction: "desc" }, ...page });
  }

  /** Code cleanup proposals that include a code finding, newest first. */
  listForCodeFinding(organizationId: string, codeFindingId: string, page: PageOptions = {}) {
    return this.list(organizationId, { contains: { field: "codeFindingIds", value: codeFindingId }, sort: { field: "createdAt", direction: "desc" }, ...page });
  }
}

// ---------- comments ----------

export class CommentsRepository extends OrgCollectionRepository<"comments"> {
  constructor(store: DataStore) {
    super(store, "comments");
  }

  listForTarget(organizationId: string, targetType: CommentTargetType, targetId: string, page: PageOptions = {}) {
    return this.list(organizationId, {
      equals: { targetType, targetId },
      sort: { field: "createdAt", direction: "asc" },
      ...page,
    });
  }
}

// ---------- audit logs ----------

export class AuditLogsRepository extends OrgCollectionRepository<"auditLogs"> {
  constructor(store: DataStore) {
    super(store, "auditLogs");
  }

  listFiltered(
    organizationId: string,
    filter: { action: string } | { actorUserId: string } | { resourceType: string; resourceId: string } | Record<never, never> = {},
    page: PageOptions = {},
  ) {
    return this.list(organizationId, {
      equals: { ...filter },
      sort: { field: "timestamp", direction: "desc" },
      ...page,
    });
  }
}

// ---------- integrations ----------

export class IntegrationsRepository extends OrgCollectionRepository<"integrations"> {
  constructor(store: DataStore) {
    super(store, "integrations");
  }
}

export class GitHubConnectionsRepository extends OrgCollectionRepository<"githubConnections"> {
  constructor(store: DataStore) {
    super(store, "githubConnections");
  }
}

// ---------- code findings ----------

export type CodeFindingFilter = { status?: string } & ({ repositoryId: string; branch?: string } | { scanId: string } | { kind: string } | Record<never, never>);

export class CodeFindingsRepository extends OrgCollectionRepository<"codeFindings"> {
  constructor(store: DataStore) {
    super(store, "codeFindings");
  }

  listFiltered(organizationId: string, filter: CodeFindingFilter = {}, sort: "confidence" | "newest" = "confidence", page: PageOptions = {}) {
    return this.list(organizationId, {
      equals: { ...filter },
      sort: sort === "confidence" ? { field: "confidence", direction: "desc" } : { field: "createdAt", direction: "desc" },
      ...page,
    });
  }

  /** Every finding of one repository branch (for reconciling a rescan). */
  async allForBranch(organizationId: string, repositoryId: string, branch: string, reader: ReadOps = this.store) {
    return reader.query(this.collection(organizationId), {
      where: [
        { field: "repositoryId", op: "==", value: repositoryId },
        { field: "branch", op: "==", value: branch },
      ],
    });
  }
}

/** All repositories over one store, for services and the composition root. */
export function createRepositories(store: DataStore) {
  return {
    members: new MembersRepository(store),
    repositories: new RepositoriesRepository(store),
    patches: new PatchesRepository(store),
    scans: new ScansRepository(store),
    flags: new FlagsRepository(store),
    findings: new FindingsRepository(store),
    codeFindings: new CodeFindingsRepository(store),
    usageImports: new UsageImportsRepository(store),
    pullRequests: new PullRequestsRepository(store),
    comments: new CommentsRepository(store),
    auditLogs: new AuditLogsRepository(store),
    integrations: new IntegrationsRepository(store),
    githubConnections: new GitHubConnectionsRepository(store),
  };
}
export type Repositories = ReturnType<typeof createRepositories>;
