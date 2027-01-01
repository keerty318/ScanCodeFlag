import type { NextRequest } from "next/server";
import { hasPermission } from "@/domain/rbac/roles";
import { loginRedirectUrl } from "@/lib/auth/redirects";
import { getServerEnv } from "@/lib/env/server";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { GITHUB_STATE_COOKIE, issueInstallState, stateCookieOptions } from "@/lib/integrations/github/install-flow";
import { userAuthorizeUrl } from "@/lib/integrations/github/user-access";
import { githubRedirect } from "@/lib/integrations/github/flow-log";
import { getIntegrationService } from "@/lib/server/services";
import { getWorkspace } from "@/lib/server/workspace";

/**
 * "Continue with GitHub": GitHub App user authorization, with the person's own
 * GitHub account (maintainers and admins; linking an installation needs an admin).
 *
 * Nothing about the GitHub account is asked or assumed here: GitHub
 * authenticates whoever signs in, and the callback reads who that is from
 * GitHub's API and links it to the signed-in FlagGuard user (uid from the
 * server-side session, never from the request).
 *
 * The state is signed, bound to this user and organization, expires after 10
 * minutes, and its nonce is also set in an httpOnly cookie: the callback
 * accepts it once, in this browser only.
 *
 * Always GitHub's user authorization (login/oauth/authorize), which always
 * returns to the callback, also when the organization has no linked
 * installation yet: the callback then links the installation the admin's
 * GitHub account can access (asking which when there are several), and sends
 * them to GitHub's install page only when the App isn't installed anywhere
 * they can reach. (GitHub's install page doesn't call back for an App that is
 * already installed, which looped.)
 */
export async function GET(request: NextRequest) {
  const FROM = "/api/integrations/github/authorize";
  const back = (code: string) => githubRedirect(FROM, new URL(`/repositories?github_error=${code}`, request.url), code);

  const workspace = await getWorkspace();
  if (workspace.status === "unauthenticated") return githubRedirect(FROM, new URL(loginRedirectUrl("/repositories"), request.url), "not_signed_in");
  if (workspace.status !== "ready") return githubRedirect(FROM, new URL("/onboarding", request.url), "no_organization");
  // Members who may import (maintainer+) connect their own GitHub account; installing the App stays admin-only.
  const role = workspace.active.membership.role;
  if (!hasPermission(role, "repositories.import")) return back("forbidden");

  const github = getGitHubConfig();
  if (!github.configured) return back("not_configured");

  const organizationId = workspace.active.organization.id;
  const integration = await getIntegrationService().getIntegration(organizationId);
  const linked = integration?.data.status === "active";
  // Linking an installation is an admin's job; the callback links the one the admin's account can access.
  if (!linked && !hasPermission(role, "integrations.manage")) return back("not_connected");

  const { state, nonce } = issueInstallState(github.config.stateSecret, { organizationId, uid: workspace.user.uid, purpose: "authorize" });
  // Must be one of the App's registered callback URLs (the same one the install flow uses).
  const base = getServerEnv().APP_URL ?? request.nextUrl.origin;
  const redirectUri = new URL("/api/integrations/github/callback", base).toString();
  const response = githubRedirect(
    FROM,
    userAuthorizeUrl(github.config.webUrl, github.config.clientId, state, redirectUri),
    linked ? "authorize_user" : "authorize_user_to_link_installation",
  );
  response.cookies.set(GITHUB_STATE_COOKIE, nonce, stateCookieOptions(request.nextUrl.protocol === "https:"));
  return response;
}
