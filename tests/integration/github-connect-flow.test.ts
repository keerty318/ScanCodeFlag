// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess, verifyInstallState } from "@/lib/integrations/github/install-flow";
import { GitHubUserAccess } from "@/lib/integrations/github/user-access";
import { GITHUB_SESSION_COOKIE, openGitHubSession } from "@/lib/integrations/github/user-session";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * The complete connection, as in the browser: the real /authorize and /callback
 * route handlers in sequence, following each Location header and keeping the
 * browser's cookies (the one-time state cookie), against the simulated GitHub
 * API (never real GitHub), with Firestore in memory. Several independent users:
 * github-independent-users.test.ts.
 * Also the regression for the redirect loop: an organization without a linked
 * installation was sent to GitHub's install page, which doesn't call back for an
 * App that is already installed, so the user came back and started over.
 */

const ORIGIN = "http://localhost:3000";
const SECRET = "s".repeat(64);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const ctx = vi.hoisted(() => ({
  signedIn: true,
  integrations: null as unknown,
  provider: null as unknown,
  store: null as unknown,
}));

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: async () => (ctx.signedIn ? { uid: "admin", email: "admin@acme.dev", emailVerified: true, displayName: "Ada Admin", photoURL: null } : null),
}));
vi.mock("@/lib/server/workspace", () => ({
  getWorkspace: async () =>
    ctx.signedIn
      ? { status: "ready", user: { uid: "admin", email: "admin@acme.dev", displayName: "Ada Admin" }, active: { organization: { id: "orgA" }, membership: { role: "admin" } } }
      : { status: "unauthenticated" },
  toActor: (u: { uid: string; email: string; displayName: string }) => ({ uid: u.uid, email: u.email, displayName: u.displayName }),
}));
vi.mock("@/lib/server/active-org", () => ({ setActiveOrgCookie: async () => undefined }));
vi.mock("@/lib/server/services", () => ({ getIntegrationService: () => ctx.integrations }));
vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => ctx.provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => ctx.store }));
vi.mock("@/lib/env/server", () => ({ getServerEnv: () => ({ APP_URL: undefined }) }));
vi.mock("@/lib/integrations/github/config", () => ({
  getGitHubConfig: () => ({
    configured: true,
    config: { appId: "1234", privateKey, slug: "scancodeflag", clientId: "Iv1.app", clientSecret: "app-secret", stateSecret: SECRET, apiUrl: "https://api.github.com", webUrl: "https://github.com" },
  }),
}));

const { GET: authorizeRoute } = await import("@/app/api/integrations/github/authorize/route");
const { GET: callbackRoute } = await import("@/app/api/integrations/github/callback/route");

let sim: ReturnType<typeof simulatedGitHub>;
let store: MemoryDataStore;
let integrations: IntegrationService;
let services: ReturnType<typeof createDomainServices>;
let logs: string[];
/** The browser's cookies (the state cookie set by /authorize goes back to /callback). */
let cookies: Map<string, string>;

const options = () => ({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "app-secret", fetchImpl: sim.fetchImpl });
const location = (res: Response) => new URL(res.headers.get("location")!, ORIGIN);
const get = (url: URL | string) => new NextRequest(new URL(String(url), ORIGIN), { headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
/** Runs a route like the browser: sends its cookies and keeps the ones the response sets or deletes. */
async function browse(route: (r: NextRequest) => Promise<Response>, url: URL | string) {
  const res = await route(get(url));
  for (const c of (res as unknown as { cookies: { getAll(): { name: string; value: string; maxAge?: number }[] } }).cookies.getAll()) {
    if (c.value === "" || c.maxAge === 0) cookies.delete(c.name);
    else cookies.set(c.name, c.value);
  }
  return res;
}

/** What GitHub does on its authorize page: the person signs in, approves, and GitHub returns to redirect_uri with a code and the same state. */
function gitHubAuthorizes(authorizeUrl: URL, code: string): URL {
  expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe("https://github.com/login/oauth/authorize");
  const back = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
  return back;
}

beforeEach(async () => {
  sim = simulatedGitHub();
  cookies = new Map();
  vi.stubGlobal("fetch", sim.fetchImpl);
  const seeded = setup();
  store = seeded.store;
  services = createDomainServices(store);
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  const provider: RepositoryProvider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  Object.assign(ctx, { signedIn: true, integrations, provider, store });
  logs = [];
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Connect GitHub: GitHub sign-in, link, list and import", () => {
  it("goes authorize → GitHub's authorize page → callback, links the existing installation and lists repositories", async () => {
    // As in the reported state: installed on GitHub (ada-gh, 111) but disconnected here.
    const { accessToken: _ignored, ...identity } = (await verifyInstallationAccess(options(), "code-ada", "111"))!;
    void _ignored;
    await integrations.completeGitHubInstallation(actors.admin, ORG, "111", identity);
    await integrations.disconnectGitHub(actors.admin, ORG);
    expect((await integrations.getIntegration(ORG))!.data.status).toBe("removed");

    // 1. /authorize → GitHub's user authorization (never the install page, which wouldn't call back), no username or email asked.
    const step1 = await browse(authorizeRoute, "/api/integrations/github/authorize");
    expect(step1.status).toBe(307);
    const toGitHub = location(step1);
    expect(toGitHub.pathname).not.toContain("/installations/new");
    expect(toGitHub.searchParams.has("login")).toBe(false);
    const state = verifyInstallState(SECRET, toGitHub.searchParams.get("state")!)!;
    expect(state).toMatchObject({ uid: "admin", organizationId: ORG, purpose: "authorize" });
    expect(state.accountHint).toBeUndefined();
    expect(toGitHub.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/integrations/github/callback`);
    // The state's nonce is also in this browser's httpOnly cookie.
    expect(cookies.get("scf_github_state")).toBe(state.nonce);

    // 2. GitHub returns to the callback, which links the installation the admin's account can access.
    const step2 = await browse(callbackRoute, gitHubAuthorizes(toGitHub, "code-ada"));
    expect(step2.status).toBe(307);
    expect(location(step2).pathname).toBe("/repositories");
    expect(location(step2).searchParams.get("github")).toBe("connected");
    expect(cookies.has("scf_github_state")).toBe(false);
    expect((await integrations.getIntegration(ORG))!.data).toMatchObject({ status: "active", installationId: "111", accountLogin: "ada-gh", authorizedBy: { githubLogin: "ada-gh" } });
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toMatchObject({ githubLogin: "ada-gh", status: "connected", installationId: "111" });

    // 3. The session cookie set on that response opens for the same Firebase user and lists only what GitHub allows.
    const sealed = cookies.get(GITHUB_SESSION_COOKIE);
    const session = openGitHubSession(SECRET, sealed, { uid: "admin", organizationId: ORG })!;
    expect(session).toMatchObject({ githubLogin: "ada-gh", installationId: "111" });
    expect(openGitHubSession(SECRET, sealed, { uid: "maint", organizationId: ORG })).toBeNull();
    const access = new GitHubUserAccess({ githubUserId: session.githubUserId, githubLogin: session.githubLogin }, session.installationId, { apiUrl: "https://api.github.com", token: session.token, fetchImpl: sim.fetchImpl, accountMatch: session.match });
    const listed = await integrations.listUserAccessibleRepositories(actors.admin, ORG, access);
    expect(listed.items.map((r) => [r.fullName, r.visibility])).toEqual([
      ["ada-gh/shop", "private"],
      ["ada-gh/blog", "public"],
    ]);
    const imported = await integrations.importUserRepositories(actors.admin, ORG, access, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    expect(imported.results[0]).toMatchObject({ status: "imported" });
  });

  it("revokes a GitHub token that can't use the installation (install flow), keeping none", async () => {
    // oscar-gh can't access ada-gh's installation 111.
    expect(await verifyInstallationAccess(options(), "code-oscar", "111")).toBeNull();
    expect(sim.world.revokedTokens).toEqual(["ghu_code-oscar"]);
  });

  it("sends the admin to GitHub's install page only when the App isn't installed on any account they can access", async () => {
    sim.world.users.get("code-ada")!.installations = [];
    const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const back = await browse(callbackRoute, gitHubAuthorizes(toGitHub, "code-ada"));
    const install = location(back);
    expect(`${install.origin}${install.pathname}`).toBe("https://github.com/apps/scancodeflag/installations/new");
    const next = verifyInstallState(SECRET, install.searchParams.get("state")!)!;
    expect(next).toMatchObject({ uid: "admin", organizationId: ORG, purpose: "install" });
    // A new one-time state for the install round trip.
    expect(cookies.get("scf_github_state")).toBe(next.nonce);
    expect(sim.world.revokedTokens).toEqual(["ghu_code-ada"]);
    expect(await integrations.getIntegration(ORG)).toBeNull();
  });

  it("asks which installation when the admin can access several, linking nothing until then", async () => {
    sim.world.installations.set(333, { account: "acme-labs", type: "Organization", suspended: false, repos: [] });
    sim.world.users.get("code-ada")!.installations = [111, 333];
    const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const back = await browse(callbackRoute, gitHubAuthorizes(toGitHub, "code-ada"));
    expect(location(back).searchParams.get("github")).toBe("choose_installation");
    expect(cookies.has("scf_github_choice")).toBe(true);
    expect(await integrations.getIntegration(ORG)).toBeNull();
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toBeNull();
  });

  it("keeps the FlagGuard session through the round trip, and resumes the callback after signing in again", async () => {
    const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const callbackUrl = gitHubAuthorizes(toGitHub, "code-ada");
    ctx.signedIn = false;
    const login = location(await browse(callbackRoute, callbackUrl));
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(`${callbackUrl.pathname}${callbackUrl.search}`);
    expect(await integrations.getIntegration(ORG)).toBeNull();
    // The state cookie survives the sign-in detour (it is only used up by the callback itself).
    expect(cookies.has("scf_github_state")).toBe(true);
    ctx.signedIn = true;
    expect(location(await browse(callbackRoute, callbackUrl)).searchParams.get("github")).toBe("connected");
  });

  it("logs every redirect's destination and reason, never codes, state, tokens or cookies", async () => {
    const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const nonce = cookies.get("scf_github_state")!;
    await browse(callbackRoute, gitHubAuthorizes(toGitHub, "code-ada"));
    const lines = logs.join("\n");
    expect(lines).toContain('"from":"/api/integrations/github/authorize","to":"https://github.com/login/oauth/authorize","reason":"authorize_user_to_link_installation"');
    expect(lines).toContain('"from":"/api/integrations/github/callback","to":"http://localhost:3000/repositories","reason":"linked_existing_installation","result":"connected"');
    expect(lines).not.toMatch(/code-ada|ghu_|state=/);
    expect(lines).not.toContain(toGitHub.searchParams.get("state")!);
    expect(lines).not.toContain(nonce);
  });
});
