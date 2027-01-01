// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderAuthError, ProviderError } from "@/domain/integrations/repository-provider";
import { ServiceError } from "@/domain/organizations/errors";

/**
 * "Connect your GitHub account": the authorize route and the callback,
 * executed for real (signed state, one-time state cookie, encrypted session
 * cookie). Only the session, the services and GitHub's answers are mocked.
 * The routes against simulated GitHub, with several users:
 * tests/integration/github-independent-users.test.ts.
 */

const SECRET = "s".repeat(64);
const ORIGIN = "https://flags.example.com";

const mocks = vi.hoisted(() => ({
  user: null as null | { uid: string; email: string; emailVerified: boolean; displayName: string; photoURL: null },
  workspace: { status: "unauthenticated" } as Record<string, unknown>,
  integration: null as null | { data: { status: string; installationId: string } },
  authorizeGitHubUser: vi.fn(),
  authorizeWithoutLinkedInstallation: vi.fn(),
  revokeUserToken: vi.fn(),
  verifyInstallationAccess: vi.fn(),
  completeGitHubInstallation: vi.fn(),
  recordGitHubConnection: vi.fn(),
  setActiveOrgCookie: vi.fn(),
}));

vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => mocks.user }));
vi.mock("@/lib/server/workspace", () => ({
  getWorkspace: async () => mocks.workspace,
  toActor: (u: { uid: string; email: string; displayName: string }) => ({ uid: u.uid, email: u.email, displayName: u.displayName }),
}));
vi.mock("@/lib/server/active-org", () => ({ setActiveOrgCookie: mocks.setActiveOrgCookie }));
vi.mock("@/lib/server/services", () => ({
  getIntegrationService: () => ({ getIntegration: async () => mocks.integration, completeGitHubInstallation: mocks.completeGitHubInstallation, recordGitHubConnection: mocks.recordGitHubConnection }),
}));
vi.mock("@/lib/env/server", () => ({ getServerEnv: () => ({ APP_URL: undefined }) }));
vi.mock("@/lib/integrations/github/config", () => ({
  getGitHubConfig: () => ({
    configured: true,
    config: { slug: "scancodeflag", stateSecret: SECRET, webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "app-secret" },
  }),
}));
vi.mock("@/lib/integrations/github/user-authorization", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/integrations/github/user-authorization")>()),
  authorizeGitHubUser: mocks.authorizeGitHubUser,
  authorizeWithoutLinkedInstallation: mocks.authorizeWithoutLinkedInstallation,
}));
// Token revocation would call GitHub: recorded instead.
vi.mock("@/lib/integrations/github/user-access", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/integrations/github/user-access")>()),
  revokeUserToken: mocks.revokeUserToken,
}));
vi.mock("@/lib/integrations/github/install-flow", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/integrations/github/install-flow")>()),
  verifyInstallationAccess: mocks.verifyInstallationAccess,
}));

const { GET: authorizeRoute } = await import("@/app/api/integrations/github/authorize/route");
const { GET: callback } = await import("@/app/api/integrations/github/callback/route");
const { signInstallState, verifyInstallState } = await import("@/lib/integrations/github/install-flow");
const { GITHUB_CHOICE_COOKIE, GITHUB_SESSION_COOKIE, openGitHubSession, openInstallationChoice } = await import("@/lib/integrations/github/user-session");

const ada = { uid: "ada", email: "ada@acme.dev", emailVerified: true, displayName: "Ada", photoURL: null };
const oscar = { uid: "oscar", email: "oscar@evil.dev", emailVerified: true, displayName: "Oscar", photoURL: null };
const ready = (role: string) => ({ status: "ready", user: ada, active: { organization: { id: "org-ada" }, membership: { role } } });

/**
 * A request from the browser that started the flow: it carries the state
 * cookie matching the URL's state (as /authorize or /install set it), unless
 * `stateCookie` says otherwise (null: no cookie).
 */
const get = (path: string, params: Record<string, string> = {}, stateCookie?: string | null) => {
  const nonce = stateCookie === undefined ? (params.state ? verifyInstallState(SECRET, params.state)?.nonce : undefined) : stateCookie;
  return new NextRequest(`${ORIGIN}${path}?${new URLSearchParams(params)}`, { headers: nonce ? { cookie: `scf_github_state=${nonce}` } : {} });
};
const location = (res: Response) => new URL(res.headers.get("location")!, ORIGIN);
const errorOf = (res: Response) => location(res).searchParams.get("github_error");
const cookieOf = (res: Response, name: string) => (res as unknown as { cookies: { get(n: string): { value: string; maxAge?: number; httpOnly?: boolean; path?: string } | undefined } }).cookies.get(name);
const sessionOf = (res: Response, uid = "ada") => openGitHubSession(SECRET, cookieOf(res, GITHUB_SESSION_COOKIE)?.value, { uid, organizationId: "org-ada" });
const stateCleared = (res: Response) => cookieOf(res, "scf_github_state")?.maxAge === 0;

beforeEach(() => {
  mocks.user = ada;
  mocks.workspace = ready("admin");
  mocks.integration = { data: { status: "active", installationId: "111" } };
  mocks.authorizeGitHubUser.mockReset().mockResolvedValue({ identity: { githubUserId: "5001", githubLogin: "ada-gh" }, token: "ghu_ada-token" });
  mocks.authorizeWithoutLinkedInstallation.mockReset().mockResolvedValue({ token: "ghu_ada-token", identity: { githubUserId: "5001", githubLogin: "ada-gh" }, installations: [{ id: "111", accountLogin: "ada-gh", suspended: false }] });
  mocks.revokeUserToken.mockReset().mockResolvedValue(true);
  mocks.verifyInstallationAccess.mockReset().mockResolvedValue({ githubUserId: "5001", githubLogin: "ada-gh", accessToken: "ghu_ada-token" });
  mocks.completeGitHubInstallation.mockReset().mockResolvedValue({ accountLogin: "ada-gh" });
  mocks.recordGitHubConnection.mockReset().mockResolvedValue(undefined);
  mocks.setActiveOrgCookie.mockReset();
});

describe("GET /api/integrations/github/authorize", () => {
  const go = () => authorizeRoute(get("/api/integrations/github/authorize"));

  it("requires a signed-in maintainer or admin; only admins may link an installation", async () => {
    mocks.workspace = { status: "unauthenticated" };
    expect(location(await go()).pathname).toBe("/login");
    mocks.workspace = { status: "no-organization", user: ada };
    expect(location(await go()).pathname).toBe("/onboarding");
    mocks.workspace = ready("viewer");
    expect(errorOf(await go())).toBe("forbidden");
    // A maintainer connects their own GitHub account through the organization's installation…
    mocks.workspace = ready("maintainer");
    expect(location(await go()).pathname).toBe("/login/oauth/authorize");
    // …but can't link an installation when there is none.
    mocks.integration = null;
    expect(errorOf(await go())).toBe("not_connected");
  });

  it("asks nothing about the GitHub account: GitHub's authorization with a signed state bound to this user and browser", async () => {
    const res = await go();
    const target = location(res);
    expect(`${target.origin}${target.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(target.searchParams.get("client_id")).toBe("Iv1.app");
    expect(target.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/integrations/github/callback`);
    // No suggested account: whoever signs in on GitHub is who gets linked.
    expect(target.searchParams.has("login")).toBe(false);
    const state = verifyInstallState(SECRET, target.searchParams.get("state")!)!;
    expect(state).toMatchObject({ uid: "ada", organizationId: "org-ada", purpose: "authorize" });
    expect(state.accountHint).toBeUndefined();
    // The nonce also goes into an httpOnly cookie, sent only to the GitHub routes.
    const cookie = cookieOf(res, "scf_github_state")!;
    expect(cookie).toMatchObject({ value: state.nonce, httpOnly: true, path: "/api/integrations/github" });
    expect(res.headers.get("set-cookie")).toMatch(/SameSite=lax/i);
    // No secret travels to the browser or GitHub.
    expect(target.toString()).not.toContain("app-secret");
  });

  it("gives every flow its own random state and nonce", async () => {
    const a = verifyInstallState(SECRET, location(await go()).searchParams.get("state")!)!;
    const b = verifyInstallState(SECRET, location(await go()).searchParams.get("state")!)!;
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce.length).toBeGreaterThanOrEqual(16);
  });

  it("uses GitHub's user authorization also when the organization has no linked installation (never the install page, which doesn't call back for an installed App)", async () => {
    mocks.integration = null;
    const target = location(await go());
    expect(`${target.origin}${target.pathname}`).toBe("https://github.com/login/oauth/authorize");
    mocks.integration = { data: { status: "removed", installationId: "111" } };
    expect(location(await go()).pathname).toBe("/login/oauth/authorize");
  });
});

describe("GET /api/integrations/github/callback (user authorization)", () => {
  const stateFor = (input: Partial<Parameters<typeof signInstallState>[1]> = {}) => signInstallState(SECRET, { uid: "ada", organizationId: "org-ada", purpose: "authorize", ...input });
  const back = (params: Record<string, string>, stateCookie?: string | null) => callback(get("/api/integrations/github/callback", params, stateCookie));

  it("authenticates the user, checks the organization's installation from Firestore, links the account and starts an encrypted session", async () => {
    const res = await back({ state: stateFor(), code: "oauth-code", installation_id: "999" });
    expect(location(res).pathname).toBe("/repositories");
    expect(errorOf(res)).toBeNull();
    expect(location(res).searchParams.get("github")).toBe("authorized");
    // The installation is the organization's linked one (111), never the URL's.
    expect(mocks.authorizeGitHubUser).toHaveBeenCalledWith(expect.anything(), "oauth-code", "111");
    // Linked to the signed-in user (from the session), as GitHub reported the account.
    expect(mocks.recordGitHubConnection).toHaveBeenCalledWith({ uid: "ada", email: "ada@acme.dev", displayName: "Ada" }, "org-ada", { githubUserId: "5001", githubLogin: "ada-gh" }, "111");
    expect(mocks.setActiveOrgCookie).toHaveBeenCalledWith("org-ada");
    expect(sessionOf(res)).toMatchObject({ githubLogin: "ada-gh", githubUserId: "5001", installationId: "111", uid: "ada", organizationId: "org-ada" });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).not.toContain("ghu_");
    expect(res.headers.get("location")).not.toContain("oauth-code");
    // The state worked once.
    expect(stateCleared(res)).toBe(true);
  });

  it("links any GitHub account the person signs in with: nothing is compared with a fixed account or email", async () => {
    for (const [id, login] of [["7001", "first-user"], ["7002", "Second-User-42"]] as const) {
      mocks.authorizeGitHubUser.mockResolvedValueOnce({ identity: { githubUserId: id, githubLogin: login }, token: `ghu_${login}` });
      const res = await back({ state: stateFor(), code: "oauth-code" });
      expect(location(res).searchParams.get("github")).toBe("authorized");
      expect(mocks.recordGitHubConnection).toHaveBeenLastCalledWith(expect.objectContaining({ uid: "ada" }), "org-ada", { githubUserId: id, githubLogin: login }, "111");
    }
  });

  it("refuses a state without this browser's state cookie (CSRF, a replayed or leaked callback URL)", async () => {
    const state = stateFor();
    expect(errorOf(await back({ state, code: "oauth-code" }, null))).toBe("invalid_state");
    // A cookie from another flow doesn't match.
    expect(errorOf(await back({ state, code: "oauth-code" }, verifyInstallState(SECRET, stateFor())!.nonce))).toBe("invalid_state");
    expect(errorOf(await back({ state, code: "oauth-code" }, "x".repeat(22)))).toBe("invalid_state");
    expect(mocks.authorizeGitHubUser).not.toHaveBeenCalled();
    expect(mocks.recordGitHubConnection).not.toHaveBeenCalled();
  });

  it("refuses when the user can't access the organization's installation", async () => {
    mocks.authorizeGitHubUser.mockResolvedValue({ identity: { githubUserId: "5002", githubLogin: "oscar-gh" }, token: null });
    const res = await back({ state: stateFor(), code: "oauth-code" });
    expect(errorOf(res)).toBe("installation_not_accessible");
    expect(sessionOf(res)).toBeNull();
    expect(mocks.recordGitHubConnection).not.toHaveBeenCalled();
  });

  it("rejects invalid state and callback parameters", async () => {
    expect(errorOf(await back({ state: "", code: "c" }))).toBe("invalid_state");
    expect(errorOf(await back({ state: "forged.signature", code: "c" }))).toBe("invalid_state");
    const otherKey = signInstallState("x".repeat(64), { uid: "ada", organizationId: "org-ada", purpose: "authorize" });
    expect(errorOf(await back({ state: otherKey, code: "c" }, "whatever-nonce-value"))).toBe("invalid_state");
    const expired = signInstallState(SECRET, { uid: "ada", organizationId: "org-ada", purpose: "authorize" }, new Date(Date.now() - 11 * 60 * 1000));
    expect(errorOf(await back({ state: expired, code: "c" }))).toBe("invalid_state");
    expect(errorOf(await back({ state: stateFor() }))).toBe("missing_code");
    expect(errorOf(await back({ state: stateFor(), error: "access_denied", error_description: "The user has denied your application access." }))).toBe("authorization_denied");
    expect(errorOf(await back({ state: stateFor(), error: "redirect_uri_mismatch" }))).toBe("failed");
    // Another person finishing Ada's flow (even with her cookie) is refused before GitHub is asked: the uid comes from the session.
    mocks.user = oscar;
    expect(errorOf(await back({ state: stateFor(), code: "c" }))).toBe("wrong_user");
    mocks.user = null;
    expect(location(await back({ state: stateFor(), code: "c" })).pathname).toBe("/login");
    expect(mocks.authorizeGitHubUser).not.toHaveBeenCalled();
  });

  it("links the only installation the admin's account can access when none is linked, then records the person", async () => {
    mocks.integration = { data: { status: "removed", installationId: "111" } };
    const res = await back({ state: stateFor(), code: "c" });
    expect(location(res).searchParams.get("github")).toBe("connected");
    expect(mocks.completeGitHubInstallation).toHaveBeenCalledWith(expect.objectContaining({ uid: "ada" }), "org-ada", "111", { githubUserId: "5001", githubLogin: "ada-gh" });
    expect(mocks.recordGitHubConnection).toHaveBeenCalledWith(expect.objectContaining({ uid: "ada" }), "org-ada", { githubUserId: "5001", githubLogin: "ada-gh" }, "111");
    expect(sessionOf(res)).toMatchObject({ installationId: "111" });
  });

  it("with several reachable installations, links nothing and lets the admin choose among GitHub's answer", async () => {
    mocks.integration = null;
    mocks.authorizeWithoutLinkedInstallation.mockResolvedValueOnce({
      token: "ghu_ada-token",
      identity: { githubUserId: "5001", githubLogin: "ada-gh" },
      installations: [
        { id: "111", accountLogin: "ada-gh", suspended: false },
        { id: "222", accountLogin: "acme", suspended: false },
        { id: "333", accountLogin: "old-org", suspended: true },
      ],
    });
    const res = await back({ state: stateFor(), code: "c" });
    expect(location(res).searchParams.get("github")).toBe("choose_installation");
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
    expect(mocks.recordGitHubConnection).not.toHaveBeenCalled();
    expect(mocks.revokeUserToken).not.toHaveBeenCalled();
    const choice = openInstallationChoice(SECRET, cookieOf(res, GITHUB_CHOICE_COOKIE)?.value, { uid: "ada", organizationId: "org-ada" });
    // Suspended installations aren't offered.
    expect(choice?.candidates).toEqual([
      { id: "111", accountLogin: "ada-gh" },
      { id: "222", accountLogin: "acme" },
    ]);
    // Sealed for Ada only; no token in clear.
    expect(openInstallationChoice(SECRET, cookieOf(res, GITHUB_CHOICE_COOKIE)?.value, { uid: "oscar", organizationId: "org-ada" })).toBeNull();
    expect(res.headers.get("set-cookie")).not.toContain("ghu_");
    expect(stateCleared(res)).toBe(true);
  });

  it("sends the admin to install the App when no installation is reachable, with a new one-time state", async () => {
    mocks.integration = null;
    mocks.authorizeWithoutLinkedInstallation.mockResolvedValueOnce({ token: "ghu_ada-token", identity: { githubUserId: "5001", githubLogin: "ada-gh" }, installations: [] });
    const res = await back({ state: stateFor(), code: "c" });
    const install = location(res);
    expect(`${install.origin}${install.pathname}`).toBe("https://github.com/apps/scancodeflag/installations/new");
    const next = verifyInstallState(SECRET, install.searchParams.get("state")!)!;
    expect(next).toMatchObject({ uid: "ada", organizationId: "org-ada", purpose: "install" });
    expect(cookieOf(res, "scf_github_state")?.value).toBe(next.nonce);
    expect(mocks.revokeUserToken).toHaveBeenCalledTimes(1);
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
  });

  it("revokes the token and reports the cause when linking fails (e.g. GitHub rejects the App key)", async () => {
    mocks.integration = null;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.completeGitHubInstallation.mockRejectedValueOnce(new ServiceError("unavailable", "x", "provider_auth", 401));
    const res = await back({ state: stateFor(), code: "c" });
    expect(errorOf(res)).toBe("app_credentials_rejected");
    expect(mocks.revokeUserToken).toHaveBeenCalledWith(expect.anything(), "ghu_ada-token");
    expect(mocks.recordGitHubConnection).not.toHaveBeenCalled();
    expect(stateCleared(res)).toBe(true);
  });

  it("hides internal errors", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    mocks.authorizeGitHubUser.mockRejectedValueOnce(new Error("token ghu_leak in message"));
    const res = await back({ state: stateFor(), code: "c" });
    expect(errorOf(res)).toBe("failed");
    expect(res.headers.get("location")).not.toContain("ghu_");
  });
});

describe("GET /api/integrations/github/callback (install, then choose repositories)", () => {
  const installed = (installationId = "111") =>
    callback(get("/api/integrations/github/callback", { state: signInstallState(SECRET, { uid: "ada", organizationId: "org-ada" }), installation_id: installationId, setup_action: "install", code: "c" }));

  it("links the installation with the identity only, records the installer's account and starts the selection session", async () => {
    const res = await installed();
    expect(location(res).searchParams.get("github")).toBe("connected");
    // The token never reaches the integration record (Firestore).
    expect(mocks.completeGitHubInstallation).toHaveBeenCalledWith(expect.anything(), "org-ada", "111", { githubUserId: "5001", githubLogin: "ada-gh" });
    expect(mocks.recordGitHubConnection).toHaveBeenCalledWith(expect.objectContaining({ uid: "ada" }), "org-ada", { githubUserId: "5001", githubLogin: "ada-gh" }, "111");
    expect(sessionOf(res)).toMatchObject({ githubLogin: "ada-gh", installationId: "111" });
  });

  it("refuses an installation id the user's GitHub account can't access (a forged URL)", async () => {
    mocks.verifyInstallationAccess.mockResolvedValueOnce(null);
    const res = await installed("222");
    expect(errorOf(res)).toBe("not_authorized");
    expect(mocks.verifyInstallationAccess).toHaveBeenCalledWith(expect.anything(), "c", "222");
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
    expect(mocks.recordGitHubConnection).not.toHaveBeenCalled();
  });

  it("revokes the installer's token when linking the installation or the account fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.completeGitHubInstallation.mockRejectedValueOnce(new ServiceError("unavailable", "x", "provider_auth", 401));
    expect(errorOf(await installed())).toBe("app_credentials_rejected");
    mocks.recordGitHubConnection.mockRejectedValueOnce(new ServiceError("conflict", "The GitHub account @ada-gh is already connected by another member of this organization."));
    const res = await installed();
    expect(errorOf(res)).toBe("github_account_in_use");
    expect(sessionOf(res)).toBeNull();
    expect(mocks.revokeUserToken).toHaveBeenCalledTimes(2);
    expect(mocks.revokeUserToken).toHaveBeenNthCalledWith(2, expect.anything(), "ghu_ada-token");
  });
});

describe("GET /api/integrations/github/callback: specific, safe failure reasons", () => {
  const install = () =>
    callback(get("/api/integrations/github/callback", { state: signInstallState(SECRET, { uid: "ada", organizationId: "org-ada" }), installation_id: "175122081", setup_action: "install", code: "one-time-code-123" }));
  const logged = () => vi.mocked(console.error).mock.calls.map((c) => c.join(" ")).join("\n");

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("reports GitHub rejecting the App's credentials (HTTP 401 on the App step) as a configuration problem", async () => {
    mocks.completeGitHubInstallation.mockRejectedValueOnce(new ServiceError("unavailable", "GitHub access was revoked or expired.", "provider_auth", 401));
    const res = await install();
    expect(errorOf(res)).toBe("app_credentials_rejected");
    expect(logged()).toContain('"flow":"install","step":"link_installation","error":"ServiceError","reason":"provider_auth","status":401,"shown":"app_credentials_rejected"');
  });

  it("maps 404, 403, rate limits, network failures and code-exchange failures to their own messages", async () => {
    const cases: [unknown, string, "verify" | "link"][] = [
      [new ServiceError("not-found", "x", "provider_not_found", 404), "installation_unknown", "link"],
      [new ServiceError("permission-denied", "x", "provider_permission", 403), "app_permission_missing", "link"],
      [new ServiceError("unavailable", "x", "rate_limited", 403), "github_unavailable", "link"],
      [new ServiceError("unavailable", "x", "provider_unavailable", null), "github_unavailable", "link"],
      [new ProviderAuthError("GitHub authorization code was invalid or expired."), "oauth_exchange_failed", "verify"],
      [new ProviderError("GitHub couldn't be reached (TypeError)."), "github_unavailable", "verify"],
      [new ServiceError("permission-denied", "not an admin"), "forbidden", "link"],
    ];
    for (const [error, code, step] of cases) {
      if (step === "verify") mocks.verifyInstallationAccess.mockRejectedValueOnce(error);
      else mocks.completeGitHubInstallation.mockRejectedValueOnce(error);
      expect(errorOf(await install()), code).toBe(code);
    }
  });

  it("never puts codes, tokens or exception text in the redirect or the log", async () => {
    mocks.completeGitHubInstallation.mockRejectedValueOnce(new Error("Firestore said: ghu_ada-token one-time-code-123"));
    const res = await install();
    expect(errorOf(res)).toBe("failed");
    expect(res.headers.get("location")).not.toMatch(/ghu_|one-time-code|Firestore/);
    expect(logged()).not.toMatch(/ghu_|one-time-code|Firestore said/);
    expect(logged()).toContain('"step":"link_installation","error":"Error"');
    expect(sessionOf(res)).toBeNull();
  });

  it("classifies user-authorization failures the same way", async () => {
    mocks.authorizeGitHubUser.mockRejectedValueOnce(new ProviderAuthError("bad code"));
    const res = await callback(get("/api/integrations/github/callback", { state: signInstallState(SECRET, { uid: "ada", organizationId: "org-ada", purpose: "authorize" }), code: "c" }));
    expect(errorOf(res)).toBe("oauth_exchange_failed");
    expect(logged()).toContain('"flow":"authorize","step":"authorize_user"');
  });
});

describe("GET /api/integrations/github/callback: linking the GitHub account to the Firebase user", () => {
  const authorizeCallback = () => callback(get("/api/integrations/github/callback", { state: signInstallState(SECRET, { uid: "ada", organizationId: "org-ada", purpose: "authorize" }), code: "c" }));

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("refuses a GitHub account another member already connected, and roles that can't import", async () => {
    mocks.recordGitHubConnection.mockRejectedValueOnce(new ServiceError("conflict", "The GitHub account @ada-gh is already connected by another member of this organization."));
    let res = await authorizeCallback();
    expect(errorOf(res)).toBe("github_account_in_use");
    expect(sessionOf(res)).toBeNull();
    expect(mocks.revokeUserToken).toHaveBeenCalledWith(expect.anything(), "ghu_ada-token");
    mocks.recordGitHubConnection.mockRejectedValueOnce(new ServiceError("permission-denied", "role"));
    res = await authorizeCallback();
    expect(errorOf(res)).toBe("forbidden");
  });
});
