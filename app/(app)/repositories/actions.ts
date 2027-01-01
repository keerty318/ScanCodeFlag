"use server";

import { refresh } from "next/cache";
import type { AvailableRepository, RepositoryImportResult } from "@/domain/integrations/integration-service";
import { ServiceError } from "@/domain/organizations/errors";
import { authenticatedAction } from "@/lib/server/action";
import { cancelInstallationChoice, completeInstallationChoice, currentGitHubSession, endGitHubSession, userAccessFor } from "@/lib/server/github-session";
import { getIntegrationService } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Repository/GitHub Server Actions. Every action re-authorizes inside the
 * service (role from Firestore); GitHub calls happen only on the server.
 */

export async function disconnectRepositoryAction(input: {
  orgId: string;
  repositoryId: string;
}): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getIntegrationService().disconnectRepository(actor, input.orgId, input.repositoryId);
    refresh();
  });
}

export async function refreshRepositoryAction(input: {
  orgId: string;
  repositoryId: string;
}): Promise<ActionResult> {
  return authenticatedAction(
    async (actor) => {
      await getIntegrationService().refreshRepository(actor, input.orgId, input.repositoryId);
      refresh();
    },
    { rateLimit: "expensive" },
  );
}

export async function setTrackedBranchesAction(input: {
  orgId: string;
  repositoryId: string;
  branches: string[];
}): Promise<ActionResult<{ trackedBranches: string[] }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getIntegrationService().setTrackedBranches(actor, input.orgId, input.repositoryId, {
        branches: input.branches,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function disconnectGitHubAction(input: {
  orgId: string;
}): Promise<ActionResult<{ repositoriesDisconnected: number }>> {
  return authenticatedAction(async (actor) => {
    const result = await getIntegrationService().disconnectGitHub(actor, input.orgId);
    refresh();
    return result;
  });
}

const SESSION_EXPIRED = "Your GitHub authorization expired (it lasts 15 minutes). Connect GitHub again to choose repositories.";

/** Authorization revoked on GitHub: the session is useless, so it's ended (and the service recorded the revocation). */
async function endSessionIfRevoked<T>(session: Parameters<typeof endGitHubSession>[0], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ServiceError && error.reason === "provider_auth") await endGitHubSession(session);
    throw error;
  }
}

/** Repositories the GitHub user who just authenticated may import (their token stays in the encrypted session cookie). */
export async function listGitHubUserRepositoriesAction(input: {
  orgId: string;
  page?: number;
}): Promise<ActionResult<{ items: AvailableRepository[]; nextPage: number | null; totalCount?: number; githubLogin: string }>> {
  return authenticatedAction(
    async (actor) => {
      const session = await currentGitHubSession(actor.uid, input.orgId);
      if (!session) throw new ServiceError("unavailable", SESSION_EXPIRED);
      return endSessionIfRevoked(session, () => getIntegrationService().listUserAccessibleRepositories(actor, input.orgId, userAccessFor(session), input.page ?? 1));
    },
    { rateLimit: "expensive" },
  );
}

/**
 * Imports the selected repositories after verifying each one on the server
 * (the user's own GitHub access and the App installation's). Ends the GitHub
 * session afterwards: the token is revoked and the cookie deleted.
 */
export async function importGitHubRepositoriesAction(input: {
  orgId: string;
  repositories: { owner: string; name: string }[];
}): Promise<ActionResult<{ results: RepositoryImportResult[] }>> {
  return authenticatedAction(
    async (actor) => {
      const session = await currentGitHubSession(actor.uid, input.orgId);
      if (!session) throw new ServiceError("unavailable", SESSION_EXPIRED);
      const result = await endSessionIfRevoked(session, () => getIntegrationService().importUserRepositories(actor, input.orgId, userAccessFor(session), { repositories: input.repositories }));
      await endGitHubSession(session);
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

/** Cancel: revokes the GitHub user token and deletes the session cookie. Nothing else changes. */
export async function endGitHubUserSessionAction(input: { orgId: string }): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await endGitHubSession(await currentGitHubSession(actor.uid, input.orgId));
    refresh();
  });
}

/**
 * Disconnects this member's own GitHub account: revokes the GitHub token (if a
 * session is open), deletes the session cookie and marks the connection
 * disconnected. The organization's installation, repositories and scan history stay.
 */
export async function disconnectMyGitHubAccountAction(input: { orgId: string }): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await endGitHubSession(await currentGitHubSession(actor.uid, input.orgId));
    await getIntegrationService().disconnectGitHubAccount(actor, input.orgId);
    refresh();
  });
}

/** Several GitHub App installations were reachable: links the one the admin picked (see completeInstallationChoice). */
export async function chooseGitHubInstallationAction(input: { orgId: string; installationId: string }): Promise<ActionResult> {
  return authenticatedAction(
    async (actor) => {
      await completeInstallationChoice(actor, input.orgId, String(input.installationId));
      refresh();
    },
    { rateLimit: "expensive" },
  );
}

/** Cancels the installation choice: nothing is linked and the GitHub token is revoked. */
export async function cancelGitHubInstallationChoiceAction(input: { orgId: string }): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await cancelInstallationChoice(actor.uid, input.orgId);
    refresh();
  });
}
