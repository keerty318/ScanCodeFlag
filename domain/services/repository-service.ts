import { repositoryIdFor } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import {
  connectRepositoryInputSchema,
  updateRepositoryInputSchema,
  type Repository,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { authorize, notFound, parseInput, type Actor } from "@/domain/services/access";

/** Connected Git repositories. Connecting/archiving is an integration change (admin). */
export class RepositoryService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
  ) {}

  /**
   * `permission`: integrations.manage (an admin adding a repository the installation can access), or
   * repositories.import (a member importing a repository their own GitHub account was verified to access).
   */
  async connect(actor: Actor, organizationId: string, input: unknown, permission: "integrations.manage" | "repositories.import" = "integrations.manage"): Promise<{ repositoryId: string }> {
    const data = parseInput(connectRepositoryInputSchema, input);
    const repositoryId = repositoryIdFor(data.provider, data.owner, data.name);

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, permission, tx);
      const existing = await this.repos.repositories.get(organizationId, repositoryId, tx);
      if (existing && existing.data.status !== "disconnected") {
        throw new ServiceError("conflict", `${data.owner}/${data.name} is already connected.`);
      }
      const doc: Record<keyof Repository, unknown> = {
        organizationId,
        provider: data.provider,
        owner: data.owner,
        name: data.name,
        fullName: `${data.owner}/${data.name}`,
        url: data.url,
        externalId: data.externalId,
        defaultBranch: data.defaultBranch,
        trackedBranches: data.trackedBranches.filter((b) => b !== data.defaultBranch),
        visibility: data.visibility,
        status: "active",
        language: data.language,
        languages: data.languages,
        lastScanId: existing?.data.lastScanId ?? null,
        lastScanAt: existing?.data.lastScanAt ?? null,
        flagCount: existing?.data.flagCount ?? 0,
        openFindingCount: existing?.data.openFindingCount ?? 0,
        createdBy: existing?.data.createdBy ?? actor.uid,
        connectedBy: actor.uid,
        connectedAt: serverTimestamp(),
        demo: false,
        simulation: { pulls: [] },
        createdAt: existing ? existing.data.createdAt : serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      tx.set(this.repos.repositories.ref(organizationId, repositoryId), doc as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "repository.connected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "repository", id: repositoryId },
        metadata: { fullName: `${data.owner}/${data.name}`, provider: data.provider, reconnected: !!existing },
      });
    });
    return { repositoryId };
  }

  async update(actor: Actor, organizationId: string, repositoryId: string, input: unknown): Promise<void> {
    const changes = parseInput(updateRepositoryInputSchema, input);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "integrations.manage", tx);
      const repo = (await this.repos.repositories.get(organizationId, repositoryId, tx)) ?? notFound("Repository");
      const defaultBranch = changes.defaultBranch ?? repo.data.defaultBranch;
      const trackedBranches = (changes.trackedBranches ?? repo.data.trackedBranches).filter((b) => b !== defaultBranch);
      tx.update(this.repos.repositories.ref(organizationId, repositoryId), {
        defaultBranch,
        trackedBranches,
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "repository.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "repository", id: repositoryId },
        metadata: { defaultBranch, trackedBranches: trackedBranches.join(",") },
      });
    });
  }

  /**
   * Marks a repository disconnected (provider access removed or revoked by an
   * admin). History is kept; reconnecting restores it.
   */
  async disconnect(actor: Actor, organizationId: string, repositoryId: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "integrations.manage", tx);
      const repo = (await this.repos.repositories.get(organizationId, repositoryId, tx)) ?? notFound("Repository");
      if (repo.data.status === "disconnected") return;
      tx.update(this.repos.repositories.ref(organizationId, repositoryId), {
        status: "disconnected",
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "integration.disconnected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "repository", id: repositoryId },
        metadata: { fullName: repo.data.fullName },
      });
    });
  }

  /**
   * Refreshes provider-owned metadata (default branch, visibility, languages).
   * Not user-editable, so no role check beyond the caller's own authorization.
   */
  async syncMetadata(
    organizationId: string,
    repositoryId: string,
    metadata: Pick<Repository, "defaultBranch" | "visibility" | "language" | "languages" | "url" | "externalId">,
  ): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const repo = (await this.repos.repositories.get(organizationId, repositoryId, tx)) ?? notFound("Repository");
      tx.update(this.repos.repositories.ref(organizationId, repositoryId), {
        ...metadata,
        trackedBranches: repo.data.trackedBranches.filter((b) => b !== metadata.defaultBranch),
        updatedAt: serverTimestamp(),
      });
    });
  }

  /** Archiving keeps history (scans, findings) but stops new scans. Never deletes. */
  async archive(actor: Actor, organizationId: string, repositoryId: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "integrations.manage", tx);
      const repo = (await this.repos.repositories.get(organizationId, repositoryId, tx)) ?? notFound("Repository");
      if (repo.data.status === "archived") return;
      tx.update(this.repos.repositories.ref(organizationId, repositoryId), {
        status: "archived",
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "repository.archived",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "repository", id: repositoryId },
        metadata: { fullName: repo.data.fullName },
      });
    });
  }
}
