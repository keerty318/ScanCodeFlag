// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orgDoc } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { Actor } from "@/domain/organizations/types";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { GitHubUserAccess } from "@/lib/integrations/github/user-access";
import { GITHUB_CHOICE_COOKIE, GITHUB_SESSION_COOKIE, openGitHubSession } from "@/lib/integrations/github/user-session";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * Independent FlagGuard users, each connecting their own GitHub account, through
 * the real /authorize and /callback handlers, following Location headers with
 * one cookie jar per browser. MOCKED: the simulated GitHub API (never real
 * GitHub) and Firestore in memory. Real-GitHub checks are separate and manual
 * (docs/github-setup.md).
 *
 *   User A  Ada   (uid "admin",    organization ORG)        ← GitHub ada-gh   → installation 111 on her own account (ada-gh/shop private, ada-gh/blog public)
 *   User B  Oscar (uid "outsider", organization OTHER_ORG)  ← GitHub oscar-gh → installation 222 on the organization oscar-corp (oscar-corp/api private)
 *   User C  Carol (uid "carol",    organization ORG_C)      ← GitHub carol-gh → installations 333 (carol-gh) and 444 (carol-labs): she picks one
 *
 * No user is asked for a GitHub username or email, none of the GitHub accounts
 * shares an email address, and nobody is compared with a developer's account.
 */

const ORIGIN = "http://localhost:3000";
const SECRET = "s".repeat(64);
const ORG_C = "orgC";
const carol: Actor = { uid: "carol", email: "carol@labs.example", displayName: "Carol" };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** One browser's cookies, as a browser keeps them across responses. */
class Jar {
  readonly cookies = new Map<string, string>();
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  absorb(response: Response): void {
    for (const c of (response as NextResponse).cookies.getAll()) {
      if (c.value === "" || c.maxAge === 0) this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
  }
}

const ctx = vi.hoisted(() => ({
  user: null as null | { uid: string; email: string | null; displayName: string | null; org: string },
  jar: null as unknown,
  integrations: null as unknown,
  provider: null as unknown,
  store: null as unknown,
}));

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: async () => (ctx.user ? { uid: ctx.user.uid, email: ctx.user.email, emailVerified: true, displayName: ctx.user.displayName, photoURL: null } : null),
}));
vi.mock("@/lib/server/workspace", () => ({
  getWorkspace: async () =>
    ctx.user
      ? { status: "ready", user: { uid: ctx.user.uid, email: ctx.user.email, displayName: ctx.user.displayName }, active: { organization: { id: ctx.user.org }, membership: { role: "admin" } } }
      : { status: "unauthenticated" },
  toActor: (u: { uid: string; email: string; displayName: string }) => ({ uid: u.uid, email: u.email, displayName: u.displayName }),
}));
// Server Actions read and write the current browser's cookies.
vi.mock("next/headers", () => ({
  cookies: async () => {
    const jar = ctx.jar as Jar;
    return {
      get: (name: string) => (jar.cookies.has(name) ? { name, value: jar.cookies.get(name)! } : undefined),
      set: (name: string, value: string) => void jar.cookies.set(name, value),
      delete: (name: string) => void jar.cookies.delete(name),
    };
  },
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
const { GET: installRoute } = await import("@/app/api/integrations/github/install/route");
const { completeInstallationChoice, cancelInstallationChoice } = await import("@/lib/server/github-session");

let sim: ReturnType<typeof simulatedGitHub>;
let store: MemoryDataStore;
let integrations: IntegrationService;
let services: ReturnType<typeof createDomainServices>;
const jars = new Map<string, Jar>();

const location = (res: Response) => new URL(res.headers.get("location")!, ORIGIN);
/** Signs in as this user, in their own browser. */
function as(actor: Actor, org: string) {
  ctx.user = { uid: actor.uid, email: actor.email, displayName: actor.displayName, org };
  if (!jars.has(actor.uid)) jars.set(actor.uid, new Jar());
  ctx.jar = jars.get(actor.uid)!;
  return ctx.jar as Jar;
}
/** A GET in the current browser: sends its cookies, keeps what the response sets. */
async function browse(route: (r: NextRequest) => Promise<Response>, url: URL | string) {
  const jar = ctx.jar as Jar;
  const res = await route(new NextRequest(new URL(String(url), ORIGIN), { headers: { cookie: jar.header() } }));
  jar.absorb(res);
  return res;
}
/** GitHub's authorize page: the person signs in (code identifies the GitHub user) and GitHub returns to redirect_uri with the same state. */
function gitHubReturns(authorizeUrl: URL, code: string): URL {
  const back = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? `${ORIGIN}/api/integrations/github/callback`);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
  return back;
}
/** The whole "Connect GitHub" round trip for the current user. */
async function connect(code: string) {
  const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
  expect(`${toGitHub.origin}${toGitHub.pathname}`).toBe("https://github.com/login/oauth/authorize");
  const callbackUrl = gitHubReturns(toGitHub, code);
  return { response: await browse(callbackRoute, callbackUrl), callbackUrl };
}
/** The current user's GitHub session from their own browser (null if none, or someone else's). */
function sessionOf(actor: Actor, org: string, jar = ctx.jar as Jar) {
  return openGitHubSession(SECRET, jar.cookies.get(GITHUB_SESSION_COOKIE), { uid: actor.uid, organizationId: org });
}
function accessFrom(session: NonNullable<ReturnType<typeof sessionOf>>) {
  return new GitHubUserAccess({ githubUserId: session.githubUserId, githubLogin: session.githubLogin }, session.installationId, {
    apiUrl: "https://api.github.com",
    token: session.token,
    fetchImpl: sim.fetchImpl,
    accountMatch: session.match,
  });
}

beforeEach(() => {
  sim = simulatedGitHub();
  // Carol can access two installations: her own account and an organization.
  sim.world.installations.set(333, { account: "carol-gh", type: "User", suspended: false, repos: ["carol-gh/notes"] });
  sim.world.installations.set(444, { account: "carol-labs", type: "Organization", suspended: false, repos: ["carol-labs/site"] });
  sim.world.repos.set("carol-gh/notes", { id: 9301, owner: "carol-gh", name: "notes", private: true, files: {} });
  sim.world.repos.set("carol-labs/site", { id: 9401, owner: "carol-labs", name: "site", private: false, files: {} });
  sim.world.users.set("code-carol", { id: 5007, login: "carol-gh", installations: [333, 444] });
  vi.stubGlobal("fetch", sim.fetchImpl);
  const seeded = setup();
  store = seeded.store;
  store.docs.set(orgDoc(ORG_C, "members", carol.uid).path, { organizationId: ORG_C, uid: carol.uid, role: "admin", email: carol.email, displayName: carol.displayName, joinedAt: new Date(), invitedBy: null });
  services = createDomainServices(store);
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  const provider: RepositoryProvider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  Object.assign(ctx, { integrations, provider, store });
  jars.clear();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("independent users connect their own GitHub accounts (mocked GitHub)", () => {
  it("User A and User B each link their own account and installation, and see only their own repositories", async () => {
    as(actors.admin, ORG);
    expect(location((await connect("code-ada")).response).searchParams.get("github")).toBe("connected");
    as(actors.outsider, OTHER_ORG);
    expect(location((await connect("code-oscar")).response).searchParams.get("github")).toBe("connected");

    // Each Firebase uid is linked to the GitHub account GitHub authenticated, in their own organization only.
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toMatchObject({ uid: "admin", githubLogin: "ada-gh", installationId: "111", status: "connected" });
    expect(await integrations.myGitHubConnection(actors.outsider, OTHER_ORG)).toMatchObject({ uid: "outsider", githubLogin: "oscar-gh", installationId: "222", status: "connected" });
    expect((await integrations.getIntegration(ORG))!.data).toMatchObject({ installationId: "111", accountLogin: "ada-gh", accountType: "User" });
    // User B's installation is on a GitHub organization.
    expect((await integrations.getIntegration(OTHER_ORG))!.data).toMatchObject({ installationId: "222", accountLogin: "oscar-corp", accountType: "Organization" });

    const a = sessionOf(actors.admin, ORG, jars.get("admin"))!;
    const b = sessionOf(actors.outsider, OTHER_ORG, jars.get("outsider"))!;
    const listedA = await integrations.listUserAccessibleRepositories(actors.admin, ORG, accessFrom(a));
    const listedB = await integrations.listUserAccessibleRepositories(actors.outsider, OTHER_ORG, accessFrom(b));
    // Private repositories are included where the account and the installation allow it.
    expect(listedA.items.map((r) => [r.fullName, r.visibility])).toEqual([
      ["ada-gh/shop", "private"],
      ["ada-gh/blog", "public"],
    ]);
    expect(listedB.items.map((r) => [r.fullName, r.visibility])).toEqual([["oscar-corp/api", "private"]]);

    await integrations.importUserRepositories(actors.admin, ORG, accessFrom(a), { repositories: [{ owner: "ada-gh", name: "shop" }] });
    await integrations.importUserRepositories(actors.outsider, OTHER_ORG, accessFrom(b), { repositories: [{ owner: "oscar-corp", name: "api" }] });
    const reposOf = async (org: string) => (await services.repos.repositories.listFiltered(org, {}, "name", { limit: 100 })).items.map((r) => r.data.fullName);
    expect(await reposOf(ORG)).toEqual(["ada-gh/shop"]);
    expect(await reposOf(OTHER_ORG)).toEqual(["oscar-corp/api"]);
  });

  it("works for GitHub accounts that share no email (no /user/emails access, no public email)", async () => {
    expect(sim.world.users.get("code-ada")!.emails).toBeUndefined();
    expect(sim.world.users.get("code-ada")!.publicEmail).toBeUndefined();
    as(actors.admin, ORG);
    expect(location((await connect("code-ada")).response).searchParams.get("github")).toBe("connected");
  });

  it("User A can't use User B's repositories, installation, session, scans or pull requests", async () => {
    as(actors.admin, ORG);
    await connect("code-ada");
    const a = sessionOf(actors.admin, ORG)!;
    await integrations.importUserRepositories(actors.admin, ORG, accessFrom(a), { repositories: [{ owner: "ada-gh", name: "shop" }] });
    as(actors.outsider, OTHER_ORG);
    await connect("code-oscar");
    const b = sessionOf(actors.outsider, OTHER_ORG)!;

    // B's GitHub token can't reach A's repository, so it can't be imported into B's organization…
    const stolen = await integrations.importUserRepositories(actors.outsider, OTHER_ORG, accessFrom(b), { repositories: [{ owner: "ada-gh", name: "shop" }] });
    expect(stolen.results[0]).toMatchObject({ status: "failed" });
    // …nor can B list or import in A's organization, even with B's own valid GitHub session.
    await expect(integrations.listUserAccessibleRepositories(actors.outsider, ORG, accessFrom(b))).rejects.toMatchObject({ code: "permission-denied" });
    await expect(integrations.importUserRepositories(actors.outsider, ORG, accessFrom(b), { repositories: [{ owner: "oscar-corp", name: "api" }] })).rejects.toMatchObject({ code: "permission-denied" });
    // A's session cookie, copied into B's browser, doesn't open for B (sealed for A's uid and organization).
    expect(openGitHubSession(SECRET, jars.get("admin")!.cookies.get(GITHUB_SESSION_COOKIE), { uid: "outsider", organizationId: OTHER_ORG })).toBeNull();
    expect(openGitHubSession(SECRET, jars.get("admin")!.cookies.get(GITHUB_SESSION_COOKIE), { uid: "outsider", organizationId: ORG })).toBeNull();

    // A's scans, reports and repositories are closed to B; B's are closed to A.
    const shopId = repositoryIdFor("github", "ada-gh", "shop");
    const scan = await services.scans.start(actors.admin, ORG, { repositoryId: shopId, branch: "main" });
    await expect(services.scans.start(actors.outsider, ORG, { repositoryId: shopId, branch: "main" })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.scans.start(actors.outsider, OTHER_ORG, { repositoryId: shopId, branch: "main" })).rejects.toMatchObject({ code: "not-found" });
    await expect(services.scans.cancel(actors.outsider, ORG, scan.scanId)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.reports.scanCsv(actors.outsider, ORG, scan.scanId)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(services.pullRequests.readiness(actors.outsider, ORG, "pr-1")).rejects.toMatchObject({ code: "permission-denied" });
    await expect(integrations.myGitHubConnection(actors.outsider, ORG)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(integrations.disconnectGitHubAccount(actors.outsider, ORG)).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("refuses a forged installation id: GitHub must confirm the user can access it", async () => {
    as(actors.admin, ORG);
    await connect("code-ada");
    // B starts a real install flow, then edits the callback URL to A's installation 111.
    as(actors.outsider, OTHER_ORG);
    const toGitHub = location(await browse(installRoute, "/api/integrations/github/install"));
    const forged = new URL(`${ORIGIN}/api/integrations/github/callback`);
    forged.searchParams.set("installation_id", "111");
    forged.searchParams.set("setup_action", "install");
    forged.searchParams.set("code", "code-oscar");
    forged.searchParams.set("state", toGitHub.searchParams.get("state")!);
    expect(location(await browse(callbackRoute, forged)).searchParams.get("github_error")).toBe("not_authorized");
    expect(await integrations.getIntegration(OTHER_ORG)).toBeNull();
    expect((await integrations.getIntegration(ORG))!.data.installationId).toBe("111");
    expect(sim.world.revokedTokens).toContain("ghu_code-oscar");
  });

  it("refuses tampered, replayed and other users' states, and forged uids", async () => {
    as(actors.admin, ORG);
    const toGitHub = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const callbackUrl = gitHubReturns(toGitHub, "code-ada");

    // Tampered state: one character changed.
    const tampered = new URL(callbackUrl);
    const state = tampered.searchParams.get("state")!;
    tampered.searchParams.set("state", `${state.slice(0, 10)}${state[10] === "A" ? "B" : "A"}${state.slice(11)}`);
    expect(location(await browse(callbackRoute, tampered)).searchParams.get("github_error")).toBe("invalid_state");
    expect(jars.get("admin")!.cookies.has("scf_github_state")).toBe(false);

    // The state cookie is gone, so even the genuine URL no longer works: start again.
    expect(location(await browse(callbackRoute, callbackUrl)).searchParams.get("github_error")).toBe("invalid_state");
    const fresh = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const genuine = gitHubReturns(fresh, "code-ada");
    expect(location(await browse(callbackRoute, genuine)).searchParams.get("github")).toBe("connected");
    // Replaying the callback URL (browser history, a leaked link) is refused: the state worked once.
    expect(location(await browse(callbackRoute, genuine)).searchParams.get("github_error")).toBe("invalid_state");

    // B opens A's callback URL in B's own browser: no state cookie there.
    as(actors.outsider, OTHER_ORG);
    const forB = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    void forB;
    expect(location(await browse(callbackRoute, genuine)).searchParams.get("github_error")).toBe("invalid_state");
    // Even with A's state cookie copied over, a state signed for A's uid is refused for B (the uid comes from B's session).
    as(actors.admin, ORG);
    const again = location(await browse(authorizeRoute, "/api/integrations/github/authorize"));
    const aliceNonce = jars.get("admin")!.cookies.get("scf_github_state")!;
    as(actors.outsider, OTHER_ORG);
    jars.get("outsider")!.cookies.set("scf_github_state", aliceNonce);
    expect(location(await browse(callbackRoute, gitHubReturns(again, "code-oscar"))).searchParams.get("github_error")).toBe("wrong_user");
    expect(await integrations.getIntegration(OTHER_ORG)).toBeNull();
  });

  it("disconnects and reconnects; another member can't take an account already linked", async () => {
    as(actors.admin, ORG);
    await connect("code-ada");
    await integrations.disconnectGitHubAccount(actors.admin, ORG);
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toMatchObject({ status: "disconnected" });
    expect(location((await connect("code-ada")).response).searchParams.get("github")).toBe("authorized");
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toMatchObject({ status: "connected", githubLogin: "ada-gh" });

    // Another member of the same organization signing in to GitHub as ada-gh is refused (one member per GitHub account).
    as(actors.maintainer, ORG);
    const res = (await connect("code-ada")).response;
    expect(location(res).searchParams.get("github_error")).toBe("github_account_in_use");
    expect(sessionOf(actors.maintainer, ORG)).toBeNull();
  });

  it("with several installations, the user picks one GitHub reported for them; nothing is linked before", async () => {
    as(carol, ORG_C);
    const { response } = await connect("code-carol");
    expect(location(response).searchParams.get("github")).toBe("choose_installation");
    expect(await integrations.getIntegration(ORG_C)).toBeNull();
    expect(jars.get("carol")!.cookies.has(GITHUB_CHOICE_COOKIE)).toBe(true);
    expect(sim.world.revokedTokens).toEqual([]);

    // Only an installation GitHub reported for her: not A's 111, even though it exists.
    await expect(completeInstallationChoice(carol, ORG_C, "111")).rejects.toMatchObject({ code: "permission-denied" });
    // Someone else's browser can't use her choice.
    as(actors.outsider, OTHER_ORG);
    jars.get("outsider")!.cookies.set(GITHUB_CHOICE_COOKIE, jars.get("carol")!.cookies.get(GITHUB_CHOICE_COOKIE)!);
    await expect(completeInstallationChoice(actors.outsider, OTHER_ORG, "444")).rejects.toMatchObject({ code: "invalid-argument" });

    as(carol, ORG_C);
    await completeInstallationChoice(carol, ORG_C, "444");
    expect((await integrations.getIntegration(ORG_C))!.data).toMatchObject({ installationId: "444", accountLogin: "carol-labs", accountType: "Organization" });
    expect(await integrations.myGitHubConnection(carol, ORG_C)).toMatchObject({ githubLogin: "carol-gh", installationId: "444" });
    expect(jars.get("carol")!.cookies.has(GITHUB_CHOICE_COOKIE)).toBe(false);
    const listed = await integrations.listUserAccessibleRepositories(carol, ORG_C, accessFrom(sessionOf(carol, ORG_C)!));
    // Only the chosen installation's repositories, not her personal installation's.
    expect(listed.items.map((r) => r.fullName)).toEqual(["carol-labs/site"]);
  });

  it("cancelling the choice links nothing and revokes the token", async () => {
    as(carol, ORG_C);
    await connect("code-carol");
    await cancelInstallationChoice(carol.uid, ORG_C);
    expect(jars.get("carol")!.cookies.has(GITHUB_CHOICE_COOKIE)).toBe(false);
    expect(sim.world.revokedTokens).toEqual(["ghu_code-carol"]);
    expect(await integrations.getIntegration(ORG_C)).toBeNull();
  });
});
