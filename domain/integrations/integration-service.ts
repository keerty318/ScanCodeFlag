import { installationClaimDoc } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import { primaryLanguage } from "@/domain/integrations/language-detection";
import { RepositoryIdentityError, verifyRepositoryIdentity } from "@/domain/integrations/repository-identity";
import {
  ProviderAuthError,
  ProviderError,
  ProviderNotConfiguredError,
  ProviderNotFoundError,
  ProviderPermissionError,
  ProviderRateLimitError,
  ProviderValidationError,
  type ProviderBranch,
  type ProviderConnection,
  type ProviderId,
  type PageResult,
  type ProviderRepository,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import type { AccountMatch } from "@/domain/integrations/github-account";
import type { GitHubConnection, GitHubIdentity, Integration } from "@/domain/models";
import { branchSchema } from "@/domain/models/common";
import { ServiceError } from "@/domain/organizations/errors";
import { authorize, notFound, type Actor } from "@/domain/services/access";
import type { RepositoryService } from "@/domain/services/repository-service";
import { z } from "zod";

/** Branch listing cap for the UI (3 pages of 100). */
export const MAX_BRANCH_PAGES = 3;

const repoRefSchema = z.object({
  owner: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
  name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
});

const trackedBranchesInputSchema = z.object({
  branches: z.array(branchSchema).max(20),
});

/** Converts provider failures into user-presentable ServiceErrors (no tokens or bodies), keeping which failure it was. */
export function toServiceError(error: unknown): never {
  if (error instanceof ServiceError) throw error;
  const status = error instanceof ProviderError ? (error.status ?? null) : null;
  if (error instanceof ProviderRateLimitError) {
    throw new ServiceError(
      "unavailable",
      error.resetAt
        ? `GitHub's rate limit was reached. Try again after ${error.resetAt.toLocaleTimeString("en-US", { timeZone: "UTC" })} UTC.`
        : "GitHub's rate limit was reached. Try again in a minute.",
      "rate_limited",
      status,
    );
  }
  if (error instanceof ProviderNotFoundError) {
    throw new ServiceError("not-found", "The repository wasn't found or the GitHub App can't access it.", "provider_not_found", status ?? 404);
  }
  if (error instanceof ProviderAuthError) {
    throw new ServiceError("unavailable", "GitHub access was revoked or expired. An admin needs to reconnect GitHub.", "provider_auth", status ?? 401);
  }
  if (error instanceof ProviderPermissionError) {
    throw new ServiceError("permission-denied", "The GitHub App doesn't have permission for this. Check its repository permissions.", "provider_permission", status ?? 403);
  }
  if (error instanceof RepositoryIdentityError) throw new ServiceError("conflict", error.message);
  if (error instanceof ProviderValidationError) throw new ServiceError("invalid-argument", error.message, "provider_validation", status);
  if (error instanceof ProviderNotConfiguredError) throw new ServiceError("unavailable", error.message, "not_configured");
  if (error instanceof ProviderError) throw new ServiceError("unavailable", "GitHub is unavailable right now. Try again shortly.", "provider_unavailable", status);
  throw error;
}

async function callProvider<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    toServiceError(error);
  }
}

const REVOKED_MESSAGE = "Your GitHub authorization expired or was revoked on GitHub. Connect GitHub again.";

function userAccessMessage(error: unknown, fullName: string, login: string): string {
  if (error instanceof ProviderNotFoundError || error instanceof ProviderPermissionError) return `Your GitHub account @${login} can't access ${fullName} through the GitHub App.`;
  if (error instanceof ProviderAuthError) return "Your GitHub authorization expired or was revoked. Connect GitHub again.";
  if (error instanceof ProviderRateLimitError) return "GitHub's rate limit was reached. Try again in a minute.";
  return `GitHub couldn't confirm your access to ${fullName}. Try again.`;
}

function appAccessMessage(error: unknown, fullName: string): string {
  if (error instanceof ProviderNotFoundError) return `The GitHub App installation can't access ${fullName}. Grant it access on GitHub ("Manage repository access"), then try again.`;
  if (error instanceof ProviderPermissionError) return `The GitHub App doesn't have the permissions it needs for ${fullName} (Metadata and Contents: read).`;
  if (error instanceof ProviderRateLimitError) return "GitHub's rate limit was reached. Try again in a minute.";
  return `GitHub couldn't confirm the App's access to ${fullName}. Try again.`;
}

export interface AvailableRepository extends ProviderRepository {
  repositoryId: string;
  connected: boolean;
}

/**
 * GitHub, as the user GitHub authenticated (GitHub App user token). Such a
 * token only reaches repositories that both the user and the App installation
 * can access, so it decides which repositories a person may import. The token
 * itself stays in lib/integrations; the domain only sees this port.
 */
export interface UserRepositoryAccess {
  /** The authenticated GitHub user (from GitHub, never from input). */
  readonly identity: GitHubIdentity;
  /** The installation the user authorized against (from the signed session). */
  readonly installationId: string;
  /** Typed username/email vs the authenticated account (from the signed session). Only "match" and "none" may proceed. */
  readonly accountMatch: AccountMatch;
  /** GET /user/installations/{id}/repositories: repositories the user and the installation can both access. */
  listInstallationRepositories(installationId: string, page: number): Promise<PageResult<ProviderRepository>>;
  /** GET /repos/{owner}/{name} as the user. */
  getRepository(repo: RepoRef): Promise<ProviderRepository>;
}

export const MAX_IMPORT_REPOSITORIES = 50;

const importRepositoriesInputSchema = z.object({
  repositories: z.array(repoRefSchema).min(1, "Select at least one repository.").max(MAX_IMPORT_REPOSITORIES, `Import at most ${MAX_IMPORT_REPOSITORIES} repositories at a time.`),
});

export type RepositoryImportResult =
  | { fullName: string; status: "imported"; repositoryId: string }
  | { fullName: string; status: "already_connected"; repositoryId: string }
  | { fullName: string; status: "failed"; message: string };

/**
 * Organization ↔ Git provider integration. Every provider call happens on the
 * server through a RepositoryProvider; only non-secret metadata is stored.
 */
export class IntegrationService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly repositories: RepositoryService,
    private readonly providerFor: (id: ProviderId) => RepositoryProvider,
  ) {}

  getIntegration(organizationId: string, provider: ProviderId = "github") {
    return this.repos.integrations.get(organizationId, provider);
  }

  private async connection(organizationId: string, provider: ProviderId = "github"): Promise<ProviderConnection> {
    const integration = await this.getIntegration(organizationId, provider);
    if (!integration || integration.data.status !== "active") {
      throw new ServiceError("conflict", "GitHub isn't connected for this organization. An admin can connect it.");
    }
    return { provider: "github", installationId: integration.data.installationId };
  }

  /**
   * Like connection(), but first checks with GitHub that the installation
   * still exists and isn't suspended. Uninstalling or suspending the App on
   * GitHub is recorded here (status + audit) instead of surfacing as a
   * misleading "repository not found". Repository records are kept, so
   * reconnecting restores them.
   */
  private async liveConnection(actor: Actor, organizationId: string): Promise<ProviderConnection> {
    const connection = await this.connection(organizationId);
    if (connection.provider !== "github") return connection;
    let suspended: boolean;
    try {
      suspended = (await this.providerFor("github").getInstallation(connection)).suspended;
    } catch (error) {
      if (!(error instanceof ProviderNotFoundError)) toServiceError(error);
      await this.recordInstallationLost(actor, organizationId, connection.installationId, "removed");
      throw new ServiceError("conflict", "The GitHub App was uninstalled on GitHub. An admin can connect GitHub again.");
    }
    if (suspended) {
      await this.recordInstallationLost(actor, organizationId, connection.installationId, "suspended");
      throw new ServiceError("conflict", "This GitHub App installation is suspended. Unsuspend it in GitHub, then connect GitHub again.");
    }
    return connection;
  }

  private async recordInstallationLost(actor: Actor, organizationId: string, installationId: string, status: "removed" | "suspended") {
    await this.store.runTransaction(async (tx) => {
      const current = await this.repos.integrations.get(organizationId, "github", tx);
      // Only the installation we checked, and only once.
      if (!current || current.data.installationId !== installationId || current.data.status !== "active") return;
      tx.update(this.repos.integrations.ref(organizationId, "github"), { status, updatedAt: serverTimestamp() });
      // An uninstalled installation can't come back; free its claim. A suspended one keeps it.
      if (status === "removed") tx.delete(installationClaimDoc(installationId));
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "integration.disconnected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { installationId, reason: status === "removed" ? "uninstalled_on_github" : "suspended_on_github" },
      });
    });
  }

  /**
   * Links a GitHub App installation to the organization. The caller (route
   * handler) must already have verified that the user controls the installation.
   */
  async completeGitHubInstallation(
    actor: Actor,
    organizationId: string,
    installationId: string,
    /** The GitHub user verified by the OAuth step (who authorized; not the installation account). */
    authorizedBy: GitHubIdentity | null = null,
  ): Promise<Integration> {
    if (!/^\d{1,20}$/.test(installationId)) throw new ServiceError("invalid-argument", "Invalid installation id.");
    await authorize(this.repos.members, organizationId, actor, "integrations.manage");
    const installation = await callProvider(() =>
      this.providerFor("github").getInstallation({ provider: "github", installationId }),
    );
    if (installation.suspended) {
      throw new ServiceError("conflict", "This GitHub App installation is suspended. Unsuspend it in GitHub first.");
    }

    return this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "integrations.manage", tx);
      const claim = await tx.get(installationClaimDoc(installationId));
      if (claim && claim.data.organizationId !== organizationId) {
        throw new ServiceError("conflict", "This GitHub installation is already linked to another organization.");
      }
      const integration = {
        organizationId,
        provider: "github" as const,
        installationId,
        accountLogin: installation.accountLogin,
        accountType: installation.accountType,
        repositorySelection: installation.repositorySelection,
        status: "active" as const,
        connectedBy: actor.uid,
        // Only the identity, field by field: a token passed along by mistake never reaches Firestore.
        authorizedBy: authorizedBy ? { githubUserId: authorizedBy.githubUserId, githubLogin: authorizedBy.githubLogin } : null,
      };
      if (!claim) {
        tx.create(installationClaimDoc(installationId), {
          organizationId,
          provider: "github",
          claimedBy: actor.uid,
          createdAt: serverTimestamp(),
        });
      }
      tx.set(this.repos.integrations.ref(organizationId, "github"), {
        ...integration,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "integration.connected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { installationId, account: installation.accountLogin, githubLogin: authorizedBy?.githubLogin ?? null },
      });
      return { ...integration, createdAt: new Date(), updatedAt: new Date() };
    });
  }

  /**
   * Unlinks the installation and marks the organization's GitHub repositories
   * disconnected (history kept). The App itself is uninstalled in GitHub.
   */
  async disconnectGitHub(actor: Actor, organizationId: string): Promise<{ repositoriesDisconnected: number }> {
    const connected = (
      await this.store.query(this.repos.repositories.collection(organizationId), {
        where: [{ field: "provider", op: "==", value: "github" }],
      })
    ).filter((r) => r.data.status === "active");
    const memberConnections = (await this.store.query(this.repos.githubConnections.collection(organizationId))).filter((c) => c.data.status === "connected");

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "integrations.manage", tx);
      const integration = (await this.repos.integrations.get(organizationId, "github", tx)) ?? notFound("GitHub integration");
      tx.update(this.repos.integrations.ref(organizationId, "github"), { status: "removed", updatedAt: serverTimestamp() });
      tx.delete(installationClaimDoc(integration.data.installationId));
      for (const repo of connected) {
        tx.update(this.repos.repositories.ref(organizationId, repo.id), {
          status: "disconnected",
          updatedAt: serverTimestamp(),
        });
      }
      // Every member's GitHub account was verified against this installation: it ends with it.
      for (const c of memberConnections) {
        tx.update(this.repos.githubConnections.ref(organizationId, c.id), { status: "disconnected", endedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      }
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "integration.disconnected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { installationId: integration.data.installationId, repositories: connected.length },
      });
    });
    return { repositoriesDisconnected: connected.length };
  }

  /** Repositories the installation can access, flagged when already connected. */
  async listAvailableRepositories(
    actor: Actor,
    organizationId: string,
    page = 1,
  ): Promise<{ items: AvailableRepository[]; nextPage: number | null; totalCount?: number }> {
    await authorize(this.repos.members, organizationId, actor, "integrations.manage");
    const connection = await this.liveConnection(actor, organizationId);
    const result = await callProvider(() => this.providerFor("github").listRepositories(connection, page));
    const ids = result.items.map((r) => repositoryIdFor("github", r.owner, r.name));
    const existing = await this.repos.repositories.getMany(organizationId, ids);
    return {
      ...result,
      items: result.items.map((r, i) => ({
        ...r,
        repositoryId: ids[i]!,
        connected: existing.get(ids[i]!)?.data.status === "active",
      })),
    };
  }

  /**
   * The repositories the authenticated GitHub user can access through this
   * organization's installation, flagged when already connected. The session
   * must belong to the organization's current installation.
   */
  async listUserAccessibleRepositories(
    actor: Actor,
    organizationId: string,
    access: UserRepositoryAccess,
    page = 1,
  ): Promise<{ items: AvailableRepository[]; nextPage: number | null; totalCount?: number; githubLogin: string }> {
    const installationId = await this.userImportGate(actor, organizationId, access);
    const result = await this.callUserAccess(actor, organizationId, () => access.listInstallationRepositories(installationId, page), access);
    const ids = result.items.map((r) => repositoryIdFor("github", r.owner, r.name));
    const existing = await this.repos.repositories.getMany(organizationId, ids);
    return {
      ...result,
      githubLogin: access.identity.githubLogin,
      items: result.items.map((r, i) => ({ ...r, repositoryId: ids[i]!, connected: existing.get(ids[i]!)?.data.status === "active" })),
    };
  }

  /**
   * Imports the selected repositories. Each one is verified on the server,
   * whatever the client sent: the authenticated user's own token must reach
   * it, the App installation must reach it, both must report the same GitHub
   * repository id, and it must not be archived. Repositories already connected
   * are reported, not duplicated. Imports only metadata: no code is changed.
   */
  async importUserRepositories(actor: Actor, organizationId: string, access: UserRepositoryAccess, input: unknown): Promise<{ results: RepositoryImportResult[] }> {
    const parsed = importRepositoriesInputSchema.safeParse(input);
    if (!parsed.success) throw new ServiceError("invalid-argument", parsed.error.issues[0]?.message ?? "Invalid repository selection.");
    const installationId = await this.userImportGate(actor, organizationId, access);
    const connection: ProviderConnection = { provider: "github", installationId };
    const provider = this.providerFor("github");

    const unique = new Map<string, RepoRef>();
    // GitHub names are case-insensitive: one entry per repository, as first selected.
    for (const r of parsed.data.repositories) {
      const key = `${r.owner}/${r.name}`.toLowerCase();
      if (!unique.has(key)) unique.set(key, r);
    }

    const results: RepositoryImportResult[] = [];
    for (const ref of unique.values()) {
      const fullName = `${ref.owner}/${ref.name}`;
      const asUser = await access.getRepository(ref).catch((error: unknown) => error);
      if (asUser instanceof ProviderAuthError) {
        // Revoked on GitHub (or expired): stop, and record it for this person.
        await this.markGitHubConnectionRevoked(actor, organizationId, access);
        throw new ServiceError("unavailable", REVOKED_MESSAGE, "provider_auth", 401);
      }
      if (asUser instanceof Error) {
        results.push({ fullName, status: "failed", message: userAccessMessage(asUser, fullName, access.identity.githubLogin) });
        continue;
      }
      const asApp = await provider.getRepository(connection, ref).catch((error: unknown) => error);
      if (asApp instanceof Error) {
        results.push({ fullName, status: "failed", message: appAccessMessage(asApp, fullName) });
        continue;
      }
      const remote = asApp as ProviderRepository;
      if (remote.externalId !== (asUser as ProviderRepository).externalId) {
        results.push({ fullName, status: "failed", message: `${fullName} resolved to different repositories for your account and the GitHub App (renamed or transferred?). Reload and try again.` });
        continue;
      }
      if (remote.archived) {
        results.push({ fullName: remote.fullName, status: "failed", message: `${remote.fullName} is archived; archived repositories can't be connected.` });
        continue;
      }
      const repositoryId = repositoryIdFor("github", remote.owner, remote.name);
      const existing = await this.repos.repositories.get(organizationId, repositoryId);
      if (existing && existing.data.status !== "disconnected") {
        results.push({ fullName: remote.fullName, status: "already_connected", repositoryId });
        continue;
      }
      try {
        await this.connectVerified(actor, organizationId, connection, remote, "repositories.import");
        results.push({ fullName: remote.fullName, status: "imported", repositoryId });
      } catch (error) {
        results.push({ fullName: remote.fullName, status: "failed", message: error instanceof ServiceError ? error.message : "Importing failed. Try again." });
      }
    }

    const batch = this.store.batch();
    stageAuditLog(this.store, batch, {
      organizationId,
      action: "repositories.imported",
      actorUid: actor.uid,
      actorEmail: actor.email,
      target: { type: "integration", id: "github" },
      metadata: {
        githubLogin: access.identity.githubLogin,
        installationId,
        imported: results.filter((r) => r.status === "imported").length,
        alreadyConnected: results.filter((r) => r.status === "already_connected").length,
        failed: results.filter((r) => r.status === "failed").length,
      },
    });
    await batch.commit();
    return { results };
  }

  /**
   * Who may list and import with a GitHub user session, checked on every call:
   * a member allowed to import (maintainer+); the typed name matched the
   * authenticated account (or none was typed); the organization's installation
   * is live and is the one the user authorized against; and this Firebase user
   * has a connected GitHub account that is the session's account.
   */
  private async userImportGate(actor: Actor, organizationId: string, access: UserRepositoryAccess): Promise<string> {
    await authorize(this.repos.members, organizationId, actor, "repositories.import");
    if (access.accountMatch === "mismatch" || access.accountMatch === "unverified") {
      throw new ServiceError(
        "conflict",
        access.accountMatch === "mismatch"
          ? `You signed in to GitHub as @${access.identity.githubLogin}, which isn't the account you entered. Correct the name, or sign in to GitHub with the account you entered, and retry.`
          : `GitHub didn't confirm that the email you entered belongs to @${access.identity.githubLogin}. Enter your GitHub username instead, and retry.`,
      );
    }
    const connection = await this.liveConnection(actor, organizationId);
    if (connection.provider !== "github" || connection.installationId !== access.installationId) {
      throw new ServiceError("conflict", "The GitHub connection changed since you authorized. Connect GitHub again.");
    }
    const mine = await this.repos.githubConnections.get(organizationId, actor.uid);
    if (!mine || mine.data.status !== "connected" || mine.data.githubUserId !== access.identity.githubUserId || mine.data.installationId !== access.installationId) {
      throw new ServiceError("conflict", "Your GitHub account isn't connected (or was disconnected). Connect GitHub again.");
    }
    return connection.installationId;
  }

  /** Failures of the person's own GitHub token; a revoked authorization is recorded on their connection. */
  private async callUserAccess<T>(actor: Actor, organizationId: string, fn: () => Promise<T>, access?: UserRepositoryAccess): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ProviderAuthError) {
        await this.markGitHubConnectionRevoked(actor, organizationId, access);
        throw new ServiceError("unavailable", REVOKED_MESSAGE, "provider_auth", 401);
      }
      if (error instanceof ProviderNotFoundError) throw new ServiceError("permission-denied", "Your GitHub account can't access this organization's GitHub App installation.", "provider_not_found", 404);
      toServiceError(error);
    }
  }

  /**
   * Records the GitHub account this member just verified with GitHub (identity
   * only, never a token). Called only after GitHub authenticated the user and
   * confirmed access to the organization's installation. A GitHub account can
   * be connected by one member of an organization at a time.
   */
  async recordGitHubConnection(
    actor: Actor,
    organizationId: string,
    identity: GitHubIdentity,
    installationId: string,
  ): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "repositories.import", tx);
      const integration = await this.repos.integrations.get(organizationId, "github", tx);
      if (!integration || integration.data.status !== "active" || integration.data.installationId !== installationId) {
        throw new ServiceError("conflict", "GitHub isn't connected for this organization. An admin can connect it.");
      }
      const others = await tx.query(this.repos.githubConnections.collection(organizationId), { where: [{ field: "githubUserId", op: "==", value: identity.githubUserId }] });
      if (others.some((c) => c.id !== actor.uid && c.data.status === "connected")) {
        throw new ServiceError("conflict", `The GitHub account @${identity.githubLogin} is already connected by another member of this organization.`);
      }
      const existing = await this.repos.githubConnections.get(organizationId, actor.uid, tx);
      tx.set(this.repos.githubConnections.ref(organizationId, actor.uid), {
        organizationId,
        uid: actor.uid,
        githubUserId: identity.githubUserId,
        githubLogin: identity.githubLogin,
        installationId,
        status: "connected",
        lastVerifiedAt: serverTimestamp(),
        endedAt: null,
        createdAt: existing?.data.createdAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      } as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "github_account.connected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { githubLogin: identity.githubLogin, githubUserId: identity.githubUserId, installationId, previous: existing?.data.githubLogin ?? null },
      });
    });
  }

  /** This member's own GitHub connection (or null). */
  async myGitHubConnection(actor: Actor, organizationId: string): Promise<GitHubConnection | null> {
    await authorize(this.repos.members, organizationId, actor, "org.read");
    return (await this.repos.githubConnections.get(organizationId, actor.uid))?.data ?? null;
  }

  /**
   * Disconnects this member's GitHub account. Nothing else changes: the
   * organization's installation, repositories and scan history stay.
   */
  async disconnectGitHubAccount(actor: Actor, organizationId: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "org.read", tx);
      const existing = await this.repos.githubConnections.get(organizationId, actor.uid, tx);
      if (!existing || existing.data.status !== "connected") return;
      tx.update(this.repos.githubConnections.ref(organizationId, actor.uid), { status: "disconnected", endedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "github_account.disconnected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { githubLogin: existing.data.githubLogin, reason: "disconnected_by_user" },
      });
    });
  }

  private async markGitHubConnectionRevoked(actor: Actor, organizationId: string, access?: UserRepositoryAccess): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const existing = await this.repos.githubConnections.get(organizationId, actor.uid, tx);
      if (!existing || existing.data.status !== "connected" || (access && existing.data.githubUserId !== access.identity.githubUserId)) return;
      tx.update(this.repos.githubConnections.ref(organizationId, actor.uid), { status: "revoked", endedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "github_account.disconnected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "integration", id: "github" },
        metadata: { githubLogin: existing.data.githubLogin, reason: "revoked_on_github" },
      });
    });
  }

  /** Connects a repository after verifying the installation can access it. */
  async connectRepository(actor: Actor, organizationId: string, input: unknown): Promise<{ repositoryId: string }> {
    const ref = repoRefSchema.safeParse(input);
    if (!ref.success) throw new ServiceError("invalid-argument", "Invalid repository.");
    await authorize(this.repos.members, organizationId, actor, "integrations.manage");
    const connection = await this.liveConnection(actor, organizationId);
    const provider = this.providerFor("github");

    const remote = await callProvider(() => provider.getRepository(connection, ref.data));
    if (remote.archived) throw new ServiceError("conflict", "Archived repositories can't be connected.");
    return this.connectVerified(actor, organizationId, connection, remote);
  }

  /** Stores a repository the installation was just verified to access (metadata only; no secrets). */
  private async connectVerified(
    actor: Actor,
    organizationId: string,
    connection: ProviderConnection,
    remote: ProviderRepository,
    permission: "integrations.manage" | "repositories.import" = "integrations.manage",
  ): Promise<{ repositoryId: string }> {
    const provider = this.providerFor("github");
    const languages = await callProvider(() => provider.detectLanguages(connection, { owner: remote.owner, name: remote.name }));
    return this.repositories.connect(actor, organizationId, {
      provider: "github",
      owner: remote.owner,
      name: remote.name,
      url: remote.url,
      externalId: remote.externalId,
      defaultBranch: remote.defaultBranch,
      visibility: remote.visibility,
      language: primaryLanguage(languages) ?? remote.primaryLanguage,
      languages,
    }, permission);
  }

  async disconnectRepository(actor: Actor, organizationId: string, repositoryId: string): Promise<void> {
    await this.repositories.disconnect(actor, organizationId, repositoryId);
  }

  /** Re-reads default branch, visibility and languages from the provider (maintainer+). */
  async refreshRepository(actor: Actor, organizationId: string, repositoryId: string): Promise<void> {
    await authorize(this.repos.members, organizationId, actor, "scans.run");
    const repo = (await this.repos.repositories.get(organizationId, repositoryId)) ?? notFound("Repository");
    if (repo.data.status !== "active") throw new ServiceError("conflict", "Reconnect the repository before refreshing it.");
    const connection = await this.connection(organizationId);
    const provider = this.providerFor("github");
    const ref = { owner: repo.data.owner, name: repo.data.name };
    const [{ remote }, languages] = await Promise.all([
      callProvider(() => verifyRepositoryIdentity(provider, connection, repo.data)),
      callProvider(() => provider.detectLanguages(connection, ref)),
    ]);
    await this.repositories.syncMetadata(organizationId, repositoryId, {
      defaultBranch: remote.defaultBranch,
      visibility: remote.visibility,
      url: remote.url,
      externalId: remote.externalId,
      language: primaryLanguage(languages) ?? remote.primaryLanguage,
      languages,
    });
  }

  /**
   * Chooses which branches besides the default are scanned (admin). Every
   * branch must exist on GitHub, read through this organization's installation
   * after checking it is still the same repository; names typed by a client
   * are never trusted.
   */
  async setTrackedBranches(actor: Actor, organizationId: string, repositoryId: string, input: unknown): Promise<{ trackedBranches: string[] }> {
    const parsed = trackedBranchesInputSchema.safeParse(input);
    if (!parsed.success) throw new ServiceError("invalid-argument", "Choose at most 20 valid branch names.");
    await authorize(this.repos.members, organizationId, actor, "integrations.manage");
    const repo = (await this.repos.repositories.get(organizationId, repositoryId)) ?? notFound("Repository");
    if (repo.data.status !== "active") throw new ServiceError("conflict", "Reconnect the repository before changing its branches.");
    if (repo.data.provider !== "github") throw new ServiceError("invalid-argument", "Branches can only be chosen for GitHub repositories.");

    const wanted = [...new Set(parsed.data.branches)].filter((b) => b !== repo.data.defaultBranch);
    if (wanted.length) {
      const connection = await this.liveConnection(actor, organizationId);
      const provider = this.providerFor("github");
      const { ref } = await callProvider(() => verifyRepositoryIdentity(provider, connection, repo.data));
      const known = new Set<string>();
      let page: number | null = 1;
      for (let pages = 0; page !== null && pages < MAX_BRANCH_PAGES; pages++) {
        const current: number = page;
        const result = await callProvider(() => provider.listBranches(connection, ref, current));
        result.items.forEach((b) => known.add(b.name));
        page = result.nextPage;
      }
      for (const branch of wanted.filter((b) => !known.has(b))) {
        // Beyond the listed pages, confirm the branch directly.
        const exists = page !== null && provider.resolveCommit
          ? await provider.resolveCommit(connection, ref, branch).then(() => true, (e) => (e instanceof ProviderNotFoundError ? false : toServiceError(e)))
          : false;
        if (!exists) throw new ServiceError("invalid-argument", `Branch "${branch}" doesn't exist in ${repo.data.fullName}.`);
      }
    }
    await this.repositories.update(actor, organizationId, repositoryId, { trackedBranches: wanted });
    return { trackedBranches: wanted };
  }

  /** Live branch list from the provider (viewer+), capped at MAX_BRANCH_PAGES pages. */
  async listBranches(
    actor: Actor,
    organizationId: string,
    repositoryId: string,
  ): Promise<{ branches: ProviderBranch[]; truncated: boolean }> {
    await authorize(this.repos.members, organizationId, actor, "repositories.read");
    const repo = (await this.repos.repositories.get(organizationId, repositoryId)) ?? notFound("Repository");
    if (repo.data.status !== "active") return { branches: [], truncated: false };
    const connection = await this.connection(organizationId);
    const provider = this.providerFor("github");
    const branches: ProviderBranch[] = [];
    let page: number | null = 1;
    let pages = 0;
    while (page !== null && pages < MAX_BRANCH_PAGES) {
      const current: number = page;
      const result = await callProvider(() =>
        provider.listBranches(connection, { owner: repo.data.owner, name: repo.data.name }, current),
      );
      branches.push(...result.items);
      page = result.nextPage;
      pages++;
    }
    return { branches, truncated: page !== null };
  }
}
