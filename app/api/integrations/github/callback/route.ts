import { NextResponse, type NextRequest } from "next/server";
import { ProviderAuthError, ProviderError } from "@/domain/integrations/repository-provider";
import { ServiceError } from "@/domain/organizations/errors";
import type { GitHubIdentity } from "@/domain/models/integration";
import { getCurrentUser } from "@/lib/auth/current-user";
import { loginRedirectUrl } from "@/lib/auth/redirects";
import type { GitHubCallbackError } from "@/lib/integrations/github/callback-errors";
import { getGitHubConfig } from "@/lib/integrations/github/config";
import { githubRedirect } from "@/lib/integrations/github/flow-log";
import {
  GITHUB_STATE_COOKIE,
  installUrl,
  issueInstallState,
  stateCookieOptions,
  stateMatchesCookie,
  verifyInstallationAccess,
  verifyInstallState,
} from "@/lib/integrations/github/install-flow";
import { revokeUserToken } from "@/lib/integrations/github/user-access";
import { authorizeGitHubUser, authorizeWithoutLinkedInstallation } from "@/lib/integrations/github/user-authorization";
import { GITHUB_CHOICE_COOKIE, GITHUB_SESSION_COOKIE, sealGitHubSession, sealInstallationChoice, sessionCookieOptions } from "@/lib/integrations/github/user-session";
import { setActiveOrgCookie } from "@/lib/server/active-org";
import { getIntegrationService } from "@/lib/server/services";
import { toActor } from "@/lib/server/workspace";

/**
 * The GitHub App's callback, for both flows (one registered Callback URL).
 * Verifies, in order:
 *   1. a signed-in FlagGuard user (uid from the server-side session cookie),
 *   2. a valid, unexpired state created for THIS user, whose nonce matches
 *      this browser's one-time state cookie (deleted now: no replay, no CSRF),
 *   3. install flow: via the OAuth code, that the GitHub user can access the
 *      installation in the URL (GitHub's /user/installations), then
 *      (IntegrationService) the admin role and that the installation isn't
 *      linked to another organization;
 *      authorize flow: via the OAuth code, who the user is on GitHub (GET
 *      /user) and that they can access the organization's linked installation
 *      (or, with none linked yet, which installations they can access).
 * Then the GitHub identity GitHub reported is linked to this Firebase user
 * (githubConnections/{uid}), and the token goes into the encrypted, 15-minute
 * session cookie used to list and import repositories. The token is never
 * stored in Firestore. Nothing typed in the browser (username, email,
 * installation, owner) is trusted.
 */
/**
 * The specific, safe reason a step failed. Server-side detail (step, error
 * class, provider status) goes to the log; the browser only gets a fixed code.
 */
function classify(error: unknown, flow: "install" | "authorize", step: string): GitHubCallbackError {
  let code: GitHubCallbackError = "failed";
  if (error instanceof ServiceError) {
    if (error.reason === "provider_auth") code = "app_credentials_rejected";
    else if (error.reason === "provider_not_found") code = "installation_unknown";
    else if (error.reason === "provider_permission") code = "app_permission_missing";
    else if (error.reason === "rate_limited" || error.reason === "provider_unavailable") code = "github_unavailable";
    else if (error.reason === "not_configured") code = "not_configured";
    else if (error.code === "permission-denied") code = "forbidden";
    else if (error.code === "conflict") code = error.message.includes("suspended") ? "suspended" : error.message.includes("already connected by another member") ? "github_account_in_use" : error.message.includes("isn't connected for this organization") ? "not_connected" : "already_linked";
  } else if (error instanceof ProviderAuthError) {
    // The user-token steps (code exchange, /user, /user/installations): GitHub refused the code or the token.
    code = "oauth_exchange_failed";
  } else if (error instanceof ProviderError) {
    code = "github_unavailable";
  }
  console.error(
    "GitHub callback failed",
    JSON.stringify({
      flow,
      step,
      error: error instanceof Error ? error.name : "unknown",
      reason: error instanceof ServiceError ? error.reason : null,
      status: error instanceof ServiceError ? error.providerStatus : error instanceof ProviderError ? error.status : null,
      shown: code,
    }),
  );
  return code;
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const FROM = "/api/integrations/github/callback";
  const secure = request.nextUrl.protocol === "https:";
  /** The state cookie works once: every response after the state check deletes it. */
  const clearState = (response: NextResponse) => {
    response.cookies.set(GITHUB_STATE_COOKIE, "", { ...stateCookieOptions(secure), maxAge: 0 });
    return response;
  };
  const fail = (code: GitHubCallbackError) => clearState(githubRedirect(FROM, new URL(`/repositories?github_error=${code}`, request.url), code));

  const user = await getCurrentUser();
  if (!user) {
    // Not signed in to FlagGuard here (expired session, or another browser): sign in, then resume this callback.
    return githubRedirect(FROM, new URL(loginRedirectUrl(`${request.nextUrl.pathname}${request.nextUrl.search}`), request.url), "not_signed_in");
  }

  const github = getGitHubConfig();
  if (!github.configured) return fail("not_configured");

  const state = verifyInstallState(github.config.stateSecret, params.get("state") ?? "");
  if (!state || !stateMatchesCookie(state, request.cookies.get(GITHUB_STATE_COOKIE)?.value)) return fail("invalid_state");
  if (state.uid !== user.uid) return fail("wrong_user");

  // The user declined on GitHub (or GitHub reported another OAuth error): nothing happens.
  const oauthError = params.get("error");
  if (oauthError) return fail(oauthError === "access_denied" ? "authorization_denied" : "failed");

  const actor = toActor(user);
  const organizationId = state.organizationId;
  const options = { webUrl: github.config.webUrl, apiUrl: github.config.apiUrl, clientId: github.config.clientId, clientSecret: github.config.clientSecret };
  const withSession = (response: NextResponse, session: { token: string; githubUserId: string; githubLogin: string; installationId: string }) => {
    response.cookies.set(GITHUB_SESSION_COOKIE, sealGitHubSession(github.config.stateSecret, { ...session, match: "none", uid: user.uid, organizationId }), sessionCookieOptions(secure));
    return clearState(response);
  };

  if (state.purpose === "authorize") {
    const code = params.get("code");
    if (!code) return fail("missing_code");
    let step = "load_integration";
    let token: string | null = null;
    try {
      const service = getIntegrationService();
      const integration = await service.getIntegration(organizationId);
      let installationId: string;
      let identity: GitHubIdentity;
      let outcome: "authorized" | "connected" = "authorized";
      if (integration?.data.status === "active") {
        // The organization's installation comes from Firestore, never from the URL.
        installationId = integration.data.installationId;
        step = "authorize_user";
        const result = await authorizeGitHubUser(options, code, installationId);
        if (!result.token) return fail("installation_not_accessible");
        token = result.token;
        identity = result.identity;
      } else {
        // No linked installation: link one this (admin's) GitHub account can access, as GitHub reports it.
        // GitHub's install page isn't used for that: it doesn't call back for an App that is already installed.
        step = "authorize_user";
        const found = await authorizeWithoutLinkedInstallation(options, code);
        token = found.token;
        identity = found.identity;
        const active = found.installations.filter((i) => !i.suspended);
        if (active.length === 0) {
          // Not installed on any account this user can reach: install it (GitHub calls back after a new installation).
          await revokeUserToken(options, token);
          token = null;
          const next = issueInstallState(github.config.stateSecret, { organizationId, uid: user.uid });
          const response = githubRedirect(FROM, installUrl(github.config.webUrl, github.config.slug, next.state), "app_not_installed_for_user");
          response.cookies.set(GITHUB_STATE_COOKIE, next.nonce, stateCookieOptions(secure));
          return response;
        }
        if (active.length > 1) {
          // Several (the user's own account, organizations): the user picks one on the Repositories page.
          // The candidates are GitHub's answer, sealed with the token; the choice is accepted only from them.
          const response = githubRedirect(FROM, new URL("/repositories?github=choose_installation", request.url), "choose_installation");
          response.cookies.set(
            GITHUB_CHOICE_COOKIE,
            sealInstallationChoice(github.config.stateSecret, {
              token,
              ...identity,
              uid: user.uid,
              organizationId,
              candidates: active.slice(0, 50).map((i) => ({ id: i.id, accountLogin: i.accountLogin })),
            }),
            sessionCookieOptions(secure),
          );
          await setActiveOrgCookie(organizationId);
          return clearState(response);
        }
        // Asks GitHub as the App (App JWT) about the installation, checks the admin role and the claim, then links it.
        step = "link_installation";
        await service.completeGitHubInstallation(actor, organizationId, active[0]!.id, identity);
        installationId = active[0]!.id;
        outcome = "connected";
      }
      // The GitHub identity GitHub authenticated, linked to this Firebase user.
      step = "record_connection";
      await service.recordGitHubConnection(actor, organizationId, identity, installationId);
      await setActiveOrgCookie(organizationId);
      const response = githubRedirect(FROM, new URL(`/repositories?github=${outcome}`, request.url), outcome === "connected" ? "linked_existing_installation" : "user_authorized");
      return withSession(response, { token, ...identity, installationId });
    } catch (error) {
      if (token) await revokeUserToken(options, token);
      return fail(classify(error, "authorize", step));
    }
  }

  // An org owner on GitHub must approve the request; nothing to link yet.
  if (params.get("setup_action") === "request") {
    return clearState(githubRedirect(FROM, new URL("/repositories?github=requested", request.url), "installation_requested"));
  }

  const installationId = params.get("installation_id") ?? "";
  const code = params.get("code");
  if (!/^\d{1,20}$/.test(installationId)) return fail("failed");
  if (!code) return fail("missing_code");

  let step = "verify_user";
  // Revoked on every failure after the exchange.
  let installToken: string | undefined;
  try {
    // The installation id comes from the URL, so GitHub must confirm this user can access it.
    const verified = await verifyInstallationAccess(options, code, installationId);
    if (!verified) return fail("not_authorized");
    // Only the identity is stored with the integration; the token goes to the encrypted session cookie only.
    const { accessToken, ...githubUser } = verified;
    installToken = accessToken;

    // Asks GitHub as the App (App JWT) about the installation, then links it in Firestore.
    step = "link_installation";
    await getIntegrationService().completeGitHubInstallation(actor, organizationId, installationId, githubUser);
    await setActiveOrgCookie(organizationId);
    const response = githubRedirect(FROM, new URL("/repositories?github=connected", request.url), "installed_and_linked");
    if (!accessToken) return clearState(response);
    step = "record_connection";
    await getIntegrationService().recordGitHubConnection(actor, organizationId, githubUser, installationId);
    return withSession(response, { token: accessToken, ...githubUser, installationId });
  } catch (error) {
    if (installToken) await revokeUserToken(options, installToken);
    return fail(classify(error, "install", step));
  }
}
