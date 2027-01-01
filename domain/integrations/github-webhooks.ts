import { z } from "zod";
import { installationClaimDoc, webhookDeliveryDoc } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import type { PullRequestService } from "@/domain/services/pull-request-service";

/**
 * GitHub webhook handling, after the route verified the signature. Webhooks
 * are only a trigger: pull request state is always re-read from GitHub with
 * the organization's installation token, never taken from the payload.
 * Deliveries are recorded once processed, so redeliveries are skipped; a
 * delivery that failed isn't recorded and can be redelivered.
 */

const SYSTEM_WEBHOOK = "system:github-webhook";
const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/;

const installationRef = z.object({ id: z.number().int().positive() });
const repositoryRef = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }),
});
const pullRequestEvent = z.object({
  action: z.string(),
  installation: installationRef,
  repository: repositoryRef,
  pull_request: z.object({ number: z.number().int().positive() }),
});
const checkEvent = z.object({
  action: z.string(),
  installation: installationRef,
  repository: repositoryRef,
  check_suite: z
    .object({ pull_requests: z.array(z.object({ number: z.number().int().positive() })) })
    .optional(),
  check_run: z
    .object({ pull_requests: z.array(z.object({ number: z.number().int().positive() })) })
    .optional(),
});
const installationEvent = z.object({ action: z.string(), installation: installationRef });

export type WebhookOutcome =
  | { result: "duplicate" }
  | { result: "ignored"; reason: string }
  | { result: "processed"; synced: number };

export class GitHubWebhookService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly pullRequests: Pick<PullRequestService, "syncByNumber">,
  ) {}

  async handle(deliveryId: string, event: string, payload: unknown): Promise<WebhookOutcome> {
    if (!DELIVERY_ID.test(deliveryId)) return { result: "ignored", reason: "invalid delivery id" };
    if (await this.store.get(webhookDeliveryDoc(deliveryId))) return { result: "duplicate" };

    const outcome = await this.dispatch(event, payload);
    const action =
      typeof (payload as { action?: unknown })?.action === "string"
        ? String((payload as { action: string }).action).slice(0, 60)
        : null;
    // Record after processing; a concurrent duplicate is harmless (processing only re-reads GitHub).
    await this.store
      .runTransaction(async (tx) => {
        if (await tx.get(webhookDeliveryDoc(deliveryId))) return;
        tx.create(webhookDeliveryDoc(deliveryId), {
          event: event.slice(0, 60),
          action,
          organizationId: outcome.organizationId,
          processedAt: serverTimestamp(),
        });
      })
      .catch(() => undefined);
    return outcome.result;
  }

  private async dispatch(
    event: string,
    payload: unknown,
  ): Promise<{ result: WebhookOutcome; organizationId: string | null }> {
    const ignored = (reason: string, organizationId: string | null = null) => ({
      result: { result: "ignored" as const, reason },
      organizationId,
    });

    if (event === "ping") return ignored("ping");

    if (event === "installation") {
      const parsed = installationEvent.safeParse(payload);
      if (!parsed.success) return ignored("malformed installation event");
      const organizationId = await this.organizationFor(parsed.data.installation.id);
      if (!organizationId) return ignored("installation not linked");
      await this.applyInstallationAction(
        organizationId,
        String(parsed.data.installation.id),
        parsed.data.action,
      );
      return { result: { result: "processed", synced: 0 }, organizationId };
    }

    let numbers: number[] = [];
    let base: z.infer<typeof checkEvent> | z.infer<typeof pullRequestEvent> | null = null;
    if (event === "pull_request") {
      const parsed = pullRequestEvent.safeParse(payload);
      if (!parsed.success) return ignored("malformed pull_request event");
      base = parsed.data;
      numbers = [parsed.data.pull_request.number];
    } else if (event === "check_suite" || event === "check_run") {
      const parsed = checkEvent.safeParse(payload);
      if (!parsed.success) return ignored(`malformed ${event} event`);
      base = parsed.data;
      numbers =
        (parsed.data.check_suite ?? parsed.data.check_run)?.pull_requests.map((p) => p.number) ??
        [];
    } else {
      return ignored(`event ${event} not handled`);
    }
    if (!numbers.length) return ignored("no pull requests");

    const organizationId = await this.organizationFor(base.installation.id);
    if (!organizationId) return ignored("installation not linked");
    // The repository must be connected to that organization, and be the same GitHub repository.
    const repositoryId = repositoryIdFor(
      "github",
      base.repository.owner.login,
      base.repository.name,
    );
    const repository = await this.repos.repositories.get(organizationId, repositoryId);
    if (!repository || repository.data.status !== "active")
      return ignored("repository not connected", organizationId);
    if (repository.data.externalId && repository.data.externalId !== String(base.repository.id))
      return ignored("repository id mismatch", organizationId);

    let synced = 0;
    for (const n of [...new Set(numbers)].slice(0, 20)) {
      synced += (await this.pullRequests.syncByNumber(organizationId, repositoryId, n)).synced;
    }
    return { result: { result: "processed", synced }, organizationId };
  }

  private async organizationFor(installationId: number): Promise<string | null> {
    const claim = await this.store.get(installationClaimDoc(String(installationId)));
    return claim?.data.organizationId ?? null;
  }

  /** Uninstall / suspend / unsuspend on GitHub, applied to the linked integration. */
  private async applyInstallationAction(
    organizationId: string,
    installationId: string,
    action: string,
  ) {
    const status =
      action === "deleted"
        ? "removed"
        : action === "suspend"
          ? "suspended"
          : action === "unsuspend"
            ? "active"
            : null;
    if (!status) return;
    await this.store.runTransaction(async (tx) => {
      const current = await this.repos.integrations.get(organizationId, "github", tx);
      if (!current || current.data.installationId !== installationId) return;
      // Unsuspending only restores an installation that was suspended (not one an admin disconnected).
      if (status === "active" && current.data.status !== "suspended") return;
      if (current.data.status === status) return;
      tx.update(this.repos.integrations.ref(organizationId, "github"), {
        status,
        updatedAt: serverTimestamp(),
      });
      if (status === "removed") tx.delete(installationClaimDoc(installationId));
      stageAuditLog(this.store, tx, {
        organizationId,
        action: status === "active" ? "integration.connected" : "integration.disconnected",
        actorUid: SYSTEM_WEBHOOK,
        actorEmail: null,
        target: { type: "integration", id: "github" },
        metadata: { installationId, reason: `github_${action}` },
      });
    });
  }
}
