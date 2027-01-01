import "server-only";
import { cookies } from "next/headers";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { GitHubUserAccess, revokeUserToken } from "@/lib/integrations/github/user-access";
import { ServiceError } from "@/domain/organizations/errors";
import type { Actor } from "@/domain/organizations/types";
import { tokenCanAccessInstallation } from "@/lib/integrations/github/install-flow";
import {
  GITHUB_CHOICE_COOKIE,
  GITHUB_SESSION_COOKIE,
  openGitHubSession,
  openInstallationChoice,
  sealGitHubSession,
  sessionCookieOptions,
  type GitHubInstallationChoice,
  type GitHubUserSession,
} from "@/lib/integrations/github/user-session";
import { getIntegrationService } from "@/lib/server/services";

/** The current GitHub user session of this Firebase user in this organization, or null. */
export async function currentGitHubSession(uid: string, organizationId: string): Promise<GitHubUserSession | null> {
  const github = getGitHubConfig();
  if (!github.configured) return null;
  return openGitHubSession(github.config.stateSecret, (await cookies()).get(GITHUB_SESSION_COOKIE)?.value, { uid, organizationId });
}

/** GitHub access as the session's user (the token stays inside the returned object). */
export function userAccessFor(session: GitHubUserSession): GitHubUserAccess {
  const github = getGitHubConfig();
  if (!github.configured) throw new Error("GitHub isn't configured.");
  return new GitHubUserAccess({ githubUserId: session.githubUserId, githubLogin: session.githubLogin }, session.installationId, { apiUrl: github.config.apiUrl, token: session.token, accountMatch: session.match });
}

/** Ends the session: revokes the token on GitHub (best effort) and deletes the cookie. */
export async function endGitHubSession(session: GitHubUserSession | null): Promise<void> {
  const github = getGitHubConfig();
  if (session && github.configured) {
    await revokeUserToken({ apiUrl: github.config.apiUrl, clientId: github.config.clientId, clientSecret: github.config.clientSecret }, session.token);
  }
  (await cookies()).delete(GITHUB_SESSION_COOKIE);
}

/** The pending installation choice of this Firebase user in this organization, or null. */
export async function currentInstallationChoice(uid: string, organizationId: string): Promise<GitHubInstallationChoice | null> {
  const github = getGitHubConfig();
  if (!github.configured) return null;
  return openInstallationChoice(github.config.stateSecret, (await cookies()).get(GITHUB_CHOICE_COOKIE)?.value, { uid, organizationId });
}

/**
 * Links the installation the user picked: only one GitHub reported for them
 * (the sealed candidates), checked with GitHub again, then linked by the
 * service (admin role, App JWT, one organization per installation). The
 * token moves to the normal selection session.
 */
export async function completeInstallationChoice(actor: Actor, organizationId: string, installationId: string): Promise<void> {
  const github = getGitHubConfig();
  if (!github.configured) throw new ServiceError("unavailable", "The GitHub App isn't configured on this server.", "not_configured");
  const choice = await currentInstallationChoice(actor.uid, organizationId);
  if (!choice) throw new ServiceError("invalid-argument", "This choice expired (it lasts 15 minutes). Connect GitHub again.");
  if (!choice.candidates.some((c) => c.id === installationId)) {
    throw new ServiceError("permission-denied", "That installation isn't one your GitHub account can access.");
  }
  if (!(await tokenCanAccessInstallation({ apiUrl: github.config.apiUrl }, choice.token, installationId))) {
    throw new ServiceError("permission-denied", "Your GitHub account can no longer access that installation. Connect GitHub again.");
  }
  const identity = { githubUserId: choice.githubUserId, githubLogin: choice.githubLogin };
  const service = getIntegrationService();
  await service.completeGitHubInstallation(actor, organizationId, installationId, identity);
  await service.recordGitHubConnection(actor, organizationId, identity, installationId);
  const jar = await cookies();
  jar.set(
    GITHUB_SESSION_COOKIE,
    sealGitHubSession(github.config.stateSecret, { token: choice.token, ...identity, uid: actor.uid, organizationId, installationId, match: "none" }),
    sessionCookieOptions(process.env.NODE_ENV === "production"),
  );
  jar.delete(GITHUB_CHOICE_COOKIE);
}

/** Cancels a pending choice: revokes the token (best effort) and deletes the cookie. */
export async function cancelInstallationChoice(uid: string, organizationId: string): Promise<void> {
  const github = getGitHubConfig();
  const choice = await currentInstallationChoice(uid, organizationId);
  if (choice && github.configured) {
    await revokeUserToken({ apiUrl: github.config.apiUrl, clientId: github.config.clientId, clientSecret: github.config.clientSecret }, choice.token);
  }
  (await cookies()).delete(GITHUB_CHOICE_COOKIE);
}
