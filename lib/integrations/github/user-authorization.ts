import "server-only";
import type { GitHubIdentity } from "@/domain/models/integration";
import { authenticatedGitHubUser, exchangeUserCode, tokenCanAccessInstallation, userAppInstallations, type VerifyInstallationOptions } from "@/lib/integrations/github/install-flow";
import { revokeUserToken } from "@/lib/integrations/github/user-access";

/**
 * Completes GitHub App user authorization: exchanges the one-time code, reads
 * the authenticated user from GitHub, and checks that this user can access
 * the organization's installation. A token that can't is revoked at once.
 */
export async function authorizeGitHubUser(
  options: VerifyInstallationOptions,
  code: string,
  installationId: string,
): Promise<{ identity: GitHubIdentity; token: string } | { identity: GitHubIdentity; token: null }> {
  const token = await exchangeUserCode(options, code);
  const identity = await authenticatedGitHubUser(options, token);
  if (await tokenCanAccessInstallation(options, token, installationId)) return { identity, token };
  await revokeUserToken(options, token);
  return { identity, token: null };
}

/**
 * The organization has no linked installation: exchanges the code, reads the
 * user from GitHub, and lists the App installations that user can access, so
 * an existing installation is linked without sending the user to GitHub's
 * install page (which doesn't call back for an App that is already installed).
 */
export async function authorizeWithoutLinkedInstallation(options: VerifyInstallationOptions, code: string) {
  const token = await exchangeUserCode(options, code);
  const identity = await authenticatedGitHubUser(options, token);
  const installations = await userAppInstallations(options, token);
  return { token, identity, installations };
}
