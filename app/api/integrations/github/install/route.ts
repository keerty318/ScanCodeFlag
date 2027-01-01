import type { NextRequest } from "next/server";
import { hasPermission } from "@/domain/rbac/roles";
import { loginRedirectUrl } from "@/lib/auth/redirects";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { findGitHubAccountId, GITHUB_LOGIN, GITHUB_STATE_COOKIE, installUrl, issueInstallState, stateCookieOptions } from "@/lib/integrations/github/install-flow";
import { sha256Hex } from "@/lib/integrations/github/user-access";
import { getWorkspace } from "@/lib/server/workspace";
import { githubRedirect } from "@/lib/integrations/github/flow-log";

/**
 * Starts the GitHub App installation for the active organization (admins only).
 * The signed state binds the round trip to this user, organization and browser.
 */
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

export async function GET(request: NextRequest) {
  const FROM = "/api/integrations/github/install";
  const back = (code: string) => githubRedirect(FROM, new URL(`/repositories?github_error=${code}`, request.url), code);

  const workspace = await getWorkspace();
  if (workspace.status === "unauthenticated") {
    return githubRedirect(FROM, new URL(loginRedirectUrl("/repositories"), request.url), "not_signed_in");
  }
  if (workspace.status !== "ready") return githubRedirect(FROM, new URL("/onboarding", request.url), "no_organization");
  if (!hasPermission(workspace.active.membership.role, "integrations.manage")) return back("forbidden");

  const github = getGitHubConfig();
  if (!github.configured) return back("not_configured");

  // Optional account name: only pre-selects where to install. It proves nothing;
  // the callback verifies the installation with the user's own GitHub authorization.
  const account = (request.nextUrl.searchParams.get("account") ?? "").trim();
  let suggestedTargetId: number | undefined;
  // An email can't select a GitHub account, so it is accepted and simply not used:
  // GitHub asks the user to sign in and choose.
  let accountHint: string | undefined;
  // Kept only as a hash, to tell the user afterwards whether the authenticated account matches it.
  const emailHintSha256 = account && EMAIL.test(account) ? sha256Hex(account) : undefined;
  if (account && !EMAIL.test(account)) {
    if (!GITHUB_LOGIN.test(account)) return back("invalid_account");
    const id = await findGitHubAccountId(github.config.apiUrl, account);
    if (id === "not_found") return back("account_not_found");
    suggestedTargetId = id ?? undefined;
    accountHint = account;
  }

  const { state, nonce } = issueInstallState(github.config.stateSecret, {
    organizationId: workspace.active.organization.id,
    uid: workspace.user.uid,
    ...(accountHint ? { accountHint } : {}),
    ...(emailHintSha256 ? { emailHintSha256 } : {}),
  });
  // GitHub's install page: it calls back after a new installation, or after changing an existing one when
  // "Redirect on update" is enabled. Linking an already-installed App goes through /authorize instead.
  const response = githubRedirect(FROM, installUrl(github.config.webUrl, github.config.slug, state, suggestedTargetId), "install_or_configure_app");
  // One-time, this browser only (see issueInstallState).
  response.cookies.set(GITHUB_STATE_COOKIE, nonce, stateCookieOptions(request.nextUrl.protocol === "https:"));
  return response;
}
