// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "@/domain/organizations/errors";

/**
 * Executes the GitHub connect routes (not just their source text): the
 * install redirect and the callback that links an installation. The signed
 * `state` is created and verified by the real install-flow code; only the
 * session, GitHub's ownership answer and the integration service are mocked.
 */

const SECRET = "s".repeat(64);
const ORIGIN = "https://flags.example.com";

const mocks = vi.hoisted(() => ({
  user: null as null | {
    uid: string;
    email: string;
    emailVerified: boolean;
    displayName: string;
    photoURL: null;
  },
  workspace: { status: "unauthenticated" } as Record<string, unknown>,
  configured: true,
  verifyInstallationAccess: vi.fn(),
  findGitHubAccountId: vi.fn(),
  completeGitHubInstallation: vi.fn(),
  setActiveOrgCookie: vi.fn(),
}));

vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => mocks.user }));
vi.mock("@/lib/server/workspace", () => ({
  getWorkspace: async () => mocks.workspace,
  toActor: (u: { uid: string; email: string; displayName: string }) => ({
    uid: u.uid,
    email: u.email,
    displayName: u.displayName,
  }),
}));
vi.mock("@/lib/server/active-org", () => ({ setActiveOrgCookie: mocks.setActiveOrgCookie }));
vi.mock("@/lib/server/services", () => ({
  getIntegrationService: () => ({ completeGitHubInstallation: mocks.completeGitHubInstallation }),
}));
vi.mock("@/lib/integrations/github/config", () => ({
  getGitHubConfig: () =>
    mocks.configured
      ? {
          configured: true,
          config: {
            slug: "scancodeflag",
            stateSecret: SECRET,
            webUrl: "https://github.com",
            apiUrl: "https://api.github.com",
            clientId: "Iv1.app",
            clientSecret: "app-secret",
          },
        }
      : { configured: false, missing: ["GITHUB_APP_ID"] },
}));
vi.mock("@/lib/integrations/github/install-flow", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/integrations/github/install-flow")>()),
  verifyInstallationAccess: mocks.verifyInstallationAccess,
  findGitHubAccountId: mocks.findGitHubAccountId,
}));

const { GET: install } = await import("@/app/api/integrations/github/install/route");
const { GET: callback } = await import("@/app/api/integrations/github/callback/route");
const { signInstallState, verifyInstallState } =
  await import("@/lib/integrations/github/install-flow");

const ada = {
  uid: "ada",
  email: "ada@acme.dev",
  emailVerified: true,
  displayName: "Ada",
  photoURL: null,
};
const oscar = {
  uid: "oscar",
  email: "oscar@evil.dev",
  emailVerified: true,
  displayName: "Oscar",
  photoURL: null,
};
const githubUser = { githubUserId: "5001", githubLogin: "ada-gh" };

const location = (res: Response) => new URL(res.headers.get("location")!, ORIGIN);
const errorOf = (res: Response) => location(res).searchParams.get("github_error");
/** From the browser that started the flow: it carries the state cookie matching the URL's state (set by /install). */
const get = (path: string, params: Record<string, string> = {}) => {
  const nonce = params.state ? verifyInstallState(SECRET, params.state)?.nonce : undefined;
  return new NextRequest(`${ORIGIN}${path}?${new URLSearchParams(params)}`, { headers: nonce ? { cookie: `scf_github_state=${nonce}` } : {} });
};
const callbackFor = (params: Record<string, string>) =>
  callback(get("/api/integrations/github/callback", params));

beforeEach(() => {
  mocks.user = ada;
  mocks.configured = true;
  mocks.verifyInstallationAccess.mockReset().mockResolvedValue(githubUser);
  mocks.completeGitHubInstallation.mockReset().mockResolvedValue({});
  mocks.setActiveOrgCookie.mockReset();
  mocks.findGitHubAccountId.mockReset().mockResolvedValue(null);
});

describe("GET /api/integrations/github/install", () => {
  const ready = (role: string) => ({
    status: "ready",
    user: ada,
    active: { organization: { id: "org-ada" }, membership: { role } },
  });

  it("sends signed-out users to login and users without an organization to onboarding", async () => {
    mocks.workspace = { status: "unauthenticated" };
    expect(location(await install(get("/api/integrations/github/install"))).pathname).toBe(
      "/login",
    );
    mocks.workspace = { status: "no-organization", user: ada };
    expect(location(await install(get("/api/integrations/github/install"))).pathname).toBe(
      "/onboarding",
    );
  });

  it("refuses maintainers and viewers, and reports a missing configuration", async () => {
    for (const role of ["maintainer", "viewer"]) {
      mocks.workspace = ready(role);
      expect(errorOf(await install(get("/api/integrations/github/install")))).toBe("forbidden");
    }
    mocks.workspace = ready("admin");
    mocks.configured = false;
    expect(errorOf(await install(get("/api/integrations/github/install")))).toBe("not_configured");
  });

  it("redirects admins to the App's install page with a state bound to them and their organization", async () => {
    mocks.workspace = ready("admin");
    const target = location(await install(get("/api/integrations/github/install")));
    expect(`${target.origin}${target.pathname}`).toBe(
      "https://github.com/apps/scancodeflag/installations/new",
    );
    const state = verifyInstallState(SECRET, target.searchParams.get("state")!);
    expect(state).toMatchObject({ uid: "ada", organizationId: "org-ada" });
    // Nothing but the state travels to GitHub.
    expect([...target.searchParams.keys()]).toEqual(["state"]);
    expect(mocks.findGitHubAccountId).not.toHaveBeenCalled();
  });

  it("accepts an email as an identifier but uses it for nothing (GitHub asks the user to choose)", async () => {
    mocks.workspace = ready("admin");
    const target = location(await install(get("/api/integrations/github/install", { account: "ada@acme.dev" })));
    expect(target.pathname).toBe("/apps/scancodeflag/installations/new");
    expect([...target.searchParams.keys()]).toEqual(["state"]);
    const state = verifyInstallState(SECRET, target.searchParams.get("state")!);
    expect(state).toMatchObject({ uid: "ada", organizationId: "org-ada" });
    expect(state?.accountHint).toBeUndefined();
    // The email isn't sent anywhere.
    expect(mocks.findGitHubAccountId).not.toHaveBeenCalled();
    expect(target.toString()).not.toContain("acme.dev");
  });

  it("rejects a malformed account name before asking GitHub", async () => {
    mocks.workspace = ready("admin");
    const withAccount = (account: string) => install(get("/api/integrations/github/install", { account }));
    expect(errorOf(await withAccount("ada@"))).toBe("invalid_account");
    expect(errorOf(await withAccount("-bad-"))).toBe("invalid_account");
    expect(errorOf(await withAccount("a".repeat(40)))).toBe("invalid_account");
    expect(errorOf(await withAccount("../users"))).toBe("invalid_account");
    expect(mocks.findGitHubAccountId).not.toHaveBeenCalled();
  });

  it("reports an unknown account and pre-selects a known one (still through the signed flow)", async () => {
    mocks.workspace = ready("admin");
    mocks.findGitHubAccountId.mockResolvedValueOnce("not_found");
    expect(errorOf(await install(get("/api/integrations/github/install", { account: "nobody-here" })))).toBe("account_not_found");

    mocks.findGitHubAccountId.mockResolvedValueOnce(4242);
    const target = location(await install(get("/api/integrations/github/install", { account: "octo-org" })));
    expect(mocks.findGitHubAccountId).toHaveBeenLastCalledWith("https://api.github.com", "octo-org");
    expect(target.pathname).toBe("/apps/scancodeflag/installations/new");
    expect(target.searchParams.get("suggested_target_id")).toBe("4242");
    // The account hint never changes who the state is bound to.
    expect(verifyInstallState(SECRET, target.searchParams.get("state")!)).toMatchObject({
      uid: "ada",
      organizationId: "org-ada",
      accountHint: "octo-org",
    });
  });

  it("continues without a suggestion when GitHub can't be asked", async () => {
    mocks.workspace = ready("admin");
    const target = location(await install(get("/api/integrations/github/install", { account: "octo-org" })));
    expect(target.pathname).toBe("/apps/scancodeflag/installations/new");
    expect(target.searchParams.has("suggested_target_id")).toBe(false);
  });
});

describe("GET /api/integrations/github/callback", () => {
  const stateFor = (uid: string, organizationId = "org-ada") =>
    signInstallState(SECRET, { uid, organizationId });
  const valid = (extra: Record<string, string> = {}) => ({
    state: stateFor("ada"),
    installation_id: "111",
    setup_action: "install",
    code: "oauth-code",
    ...extra,
  });

  it("requires a signed-in user and keeps the callback to resume after login", async () => {
    mocks.user = null;
    const res = location(await callbackFor(valid()));
    expect(res.pathname).toBe("/login");
    expect(res.searchParams.get("next")).toContain("/api/integrations/github/callback");
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
  });

  it("rejects missing, forged and expired state, and another user's state", async () => {
    expect(errorOf(await callbackFor({ ...valid(), state: "" }))).toBe("invalid_state");
    expect(
      errorOf(
        await callbackFor({
          ...valid(),
          state: signInstallState("x".repeat(64), { uid: "ada", organizationId: "org-ada" }),
        }),
      ),
    ).toBe("invalid_state");
    const expired = signInstallState(
      SECRET,
      { uid: "ada", organizationId: "org-ada" },
      new Date(Date.now() - 11 * 60 * 1000),
    );
    expect(errorOf(await callbackFor({ ...valid(), state: expired }))).toBe("invalid_state");
    // Oscar finishing a flow that Ada started (or replaying her link) is refused.
    mocks.user = oscar;
    expect(errorOf(await callbackFor(valid()))).toBe("wrong_user");
    expect(mocks.verifyInstallationAccess).not.toHaveBeenCalled();
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
  });

  it("links nothing for pending owner approval, bad installation ids or a missing code", async () => {
    expect(
      location(await callbackFor(valid({ setup_action: "request" }))).searchParams.get("github"),
    ).toBe("requested");
    expect(errorOf(await callbackFor(valid({ installation_id: "../123" })))).toBe("failed");
    const withoutCode: Record<string, string> = valid();
    delete withoutCode.code;
    expect(errorOf(await callbackFor(withoutCode))).toBe("missing_code");
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
  });

  it("refuses when GitHub says the user can't access the installation (a typed id isn't authorization)", async () => {
    mocks.verifyInstallationAccess.mockResolvedValue(null);
    expect(errorOf(await callbackFor(valid({ installation_id: "999" })))).toBe("not_authorized");
    expect(mocks.verifyInstallationAccess).toHaveBeenCalledWith(
      expect.anything(),
      "oauth-code",
      "999",
    );
    expect(mocks.completeGitHubInstallation).not.toHaveBeenCalled();
  });

  it("links the installation to the organization from the signed state, never from the URL", async () => {
    const res = await callbackFor({ ...valid(), organizationId: "org-oscar", orgId: "org-oscar" });
    expect(location(res).searchParams.get("github")).toBe("connected");
    expect(mocks.completeGitHubInstallation).toHaveBeenCalledWith(
      { uid: "ada", email: "ada@acme.dev", displayName: "Ada" },
      "org-ada",
      "111",
      githubUser,
    );
    expect(mocks.setActiveOrgCookie).toHaveBeenCalledWith("org-ada");
    // The one-time code never comes back in the redirect.
    expect(res.headers.get("location")).not.toContain("oauth-code");
  });

  it("links the installation the admin just installed regardless of the name in the state (never used to pick it)", async () => {
    const withHint = (accountHint: string) =>
      callbackFor(valid({ state: signInstallState(SECRET, { uid: "ada", organizationId: "org-ada", accountHint }) }));
    mocks.completeGitHubInstallation.mockResolvedValue({ accountLogin: "Acme-Corp" });

    for (const hint of ["acme-corp", "ADA-GH", "someone-else"]) {
      const res = location(await withHint(hint));
      expect(res.searchParams.get("github")).toBe("connected");
      // The name is never echoed back.
      expect(res.toString()).not.toContain(hint);
    }
    expect(mocks.completeGitHubInstallation).toHaveBeenLastCalledWith(expect.anything(), "org-ada", "111", githubUser);
  });

  it("re-links on 'update' (repository selection changed on GitHub)", async () => {
    expect(
      location(await callbackFor(valid({ setup_action: "update" }))).searchParams.get("github"),
    ).toBe("connected");
    expect(mocks.completeGitHubInstallation).toHaveBeenCalledTimes(1);
  });

  it("maps service refusals to user-facing errors without details", async () => {
    mocks.completeGitHubInstallation.mockRejectedValueOnce(
      new ServiceError("permission-denied", "not an admin"),
    );
    expect(errorOf(await callbackFor(valid()))).toBe("forbidden");
    mocks.completeGitHubInstallation.mockRejectedValueOnce(
      new ServiceError(
        "conflict",
        "This GitHub installation is already linked to another organization.",
      ),
    );
    expect(errorOf(await callbackFor(valid()))).toBe("already_linked");
    mocks.completeGitHubInstallation.mockRejectedValueOnce(
      new ServiceError("conflict", "This GitHub App installation is suspended."),
    );
    expect(errorOf(await callbackFor(valid()))).toBe("suspended");
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    mocks.completeGitHubInstallation.mockRejectedValueOnce(new Error("boom: internal detail"));
    const res = await callbackFor(valid());
    expect(errorOf(res)).toBe("failed");
    expect(res.headers.get("location")).not.toContain("boom");
    expect(mocks.setActiveOrgCookie).not.toHaveBeenCalled();
  });
});
