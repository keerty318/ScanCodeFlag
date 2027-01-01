// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { AccountMatch } from "@/domain/integrations/github-account";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { GitHubUserAccess, revokeUserToken } from "@/lib/integrations/github/user-access";
import { authorizeGitHubUser } from "@/lib/integrations/github/user-authorization";
import { openGitHubSession, sealGitHubSession } from "@/lib/integrations/github/user-session";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * Several people, each with their own GitHub account, in the same app (never
 * real GitHub: the simulated GitHub API; Firestore in memory).
 *
 *   ORG       Ada  (admin, Firebase uid "admin") ← GitHub ada-gh  → installed the App: installation 111 (ada-gh/shop private, ada-gh/blog public)
 *   ORG       Max  (maintainer, uid "maint")     ← GitHub max-gh  → a collaborator on ada-gh/shop only
 *   OTHER_ORG Oscar (admin, uid "outsider")      ← GitHub oscar-gh → installation 222 (oscar-corp/api)
 *
 * Each person authorizes with GitHub themselves; GitHub decides what their own
 * token can reach, and the server checks it again on every list and import.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SECRET = "s".repeat(64);
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;
let services: ReturnType<typeof createDomainServices>;
let integrations: IntegrationService;

vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));

const options = () => ({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "app-secret", fetchImpl: sim.fetchImpl });
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const accessFor = (identity: { githubUserId: string; githubLogin: string }, installationId: string, token: string, accountMatch: AccountMatch = "match") =>
  new GitHubUserAccess(identity, installationId, { apiUrl: "https://api.github.com", token, fetchImpl: sim.fetchImpl, accountMatch });

/** The authorize callback for one person: GitHub authenticates them, then the server links the account to their Firebase uid. */
async function signInWithGitHub(code: string, actor: typeof actors.admin, org: string, installationId: string) {
  const result = await authorizeGitHubUser(options(), code, installationId);
  if (!result.token) throw new Error("installation not accessible");
  await integrations.recordGitHubConnection(actor, org, result.identity, installationId);
  return accessFor(result.identity, installationId, result.token);
}

beforeEach(async () => {
  sim = simulatedGitHub();
  sim.world.users.set("code-max", { id: 5003, login: "max-gh", installations: [111], repos: ["ada-gh/shop"] });
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  const seeded = setup();
  store = seeded.store;
  services = createDomainServices(store);
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  // Admins install the App for their organizations (install callback: verify, link).
  for (const [org, actor, code, id] of [[ORG, actors.admin, "code-ada", "111"], [OTHER_ORG, actors.outsider, "code-oscar", "222"]] as const) {
    const verified = (await verifyInstallationAccess(options(), code, id))!;
    await integrations.completeGitHubInstallation(actor, org, id, { githubUserId: verified.githubUserId, githubLogin: verified.githubLogin });
  }
});

describe("two people connect their own GitHub accounts", () => {
  it("links each verified GitHub account to its own Firebase user, storing identity only", async () => {
    await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    expect(await integrations.myGitHubConnection(actors.admin, ORG)).toMatchObject({ uid: "admin", githubLogin: "ada-gh", githubUserId: "5001", installationId: "111", status: "connected" });
    expect(await integrations.myGitHubConnection(actors.maintainer, ORG)).toMatchObject({ uid: "maint", githubLogin: "max-gh", githubUserId: "5003", status: "connected" });
    expect(await integrations.myGitHubConnection(actors.viewer, ORG)).toBeNull();
    expect(JSON.stringify([...store.docs.values()])).not.toMatch(/ghu_|access_token|BEGIN .*PRIVATE KEY/);
  });

  it("shows each person only the repositories their own GitHub account can access, public and private", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    const adaRepos = await integrations.listUserAccessibleRepositories(actors.admin, ORG, ada);
    expect(adaRepos.items.map((r) => [r.fullName, r.visibility])).toEqual([
      ["ada-gh/shop", "private"],
      ["ada-gh/blog", "public"],
    ]);
    const maxRepos = await integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max);
    expect(maxRepos).toMatchObject({ githubLogin: "max-gh" });
    expect(maxRepos.items.map((r) => r.fullName)).toEqual(["ada-gh/shop"]);
  });

  it("imports with each person's own access: an unauthorized import is refused, a shared repository isn't duplicated", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    const attempt = await integrations.importUserRepositories(actors.maintainer, ORG, max, { repositories: [{ owner: "ada-gh", name: "blog" }, { owner: "ada-gh", name: "shop" }] });
    expect(attempt.results).toEqual([
      // In the organization's installation, but Max's GitHub account can't access it: never imported for him.
      { fullName: "ada-gh/blog", status: "failed", message: "Your GitHub account @max-gh can't access ada-gh/blog through the GitHub App." },
      { fullName: "ada-gh/shop", status: "imported", repositoryId: repositoryIdFor("github", "ada-gh", "shop") },
    ]);
    expect((await services.repos.repositories.get(ORG, repositoryIdFor("github", "ada-gh", "shop")))!.data).toMatchObject({ connectedBy: "maint", visibility: "private" });
    // Ada imports both: shop already exists in the organization (no duplicate), blog is hers to import.
    const second = await integrations.importUserRepositories(actors.admin, ORG, ada, { repositories: [{ owner: "ada-gh", name: "shop" }, { owner: "ada-gh", name: "blog" }] });
    expect(second.results.map((r) => [r.fullName, r.status])).toEqual([
      ["ada-gh/shop", "already_connected"],
      ["ada-gh/blog", "imported"],
    ]);
    expect((await store.query(orgCollection(ORG, "repositories"))).length).toBe(2);
    const audits = (await store.query(orgCollection(ORG, "auditLogs"))).filter((a) => a.data.action === "repositories.imported").map((a) => [a.data.actorUserId, a.data.metadata.githubLogin]);
    expect(audits).toEqual(expect.arrayContaining([["maint", "max-gh"], ["admin", "ada-gh"]]));
  });

  it("never shares a GitHub connection: one person can't use another's session or link another's account", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    // Max holding Ada's GitHub session (e.g. a stolen cookie value) is refused on the server.
    await expectCode(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, ada), "conflict");
    await expectCode(integrations.importUserRepositories(actors.maintainer, ORG, ada, { repositories: [{ owner: "ada-gh", name: "blog" }] }), "conflict");
    // Max can't link Ada's GitHub account to himself.
    await expect(integrations.recordGitHubConnection(actors.maintainer, ORG, { githubUserId: "5001", githubLogin: "ada-gh" }, "111")).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already connected by another member"),
    });
    // The encrypted session is bound to its Firebase user: Max can't even open Ada's.
    const sealed = sealGitHubSession(SECRET, { token: "ghu_code-ada", githubUserId: "5001", githubLogin: "ada-gh", uid: "admin", organizationId: ORG, installationId: "111", match: "match" });
    expect(openGitHubSession(SECRET, sealed, { uid: "maint", organizationId: ORG })).toBeNull();
    expect(openGitHubSession(SECRET, sealed, { uid: "admin", organizationId: ORG })).not.toBeNull();
  });

  it("keeps organizations isolated", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const oscar = await signInWithGitHub("code-oscar", actors.outsider, OTHER_ORG, "222");
    await integrations.importUserRepositories(actors.outsider, OTHER_ORG, oscar, { repositories: [{ owner: "oscar-corp", name: "api" }] });
    await integrations.importUserRepositories(actors.admin, ORG, ada, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    // Not a member of the other organization: refused, whatever session they hold.
    await expectCode(integrations.listUserAccessibleRepositories(actors.outsider, ORG, oscar), "permission-denied");
    await expectCode(integrations.importUserRepositories(actors.admin, OTHER_ORG, ada, { repositories: [{ owner: "ada-gh", name: "blog" }] }), "permission-denied");
    // Ada's GitHub account can't be used against Oscar's installation, and knowing a repository name grants nothing.
    await expectCode(integrations.recordGitHubConnection(actors.outsider, OTHER_ORG, { githubUserId: "5001", githubLogin: "ada-gh" }, "111"), "conflict");
    expect((await store.query(orgCollection(ORG, "repositories"))).map((r) => r.data.fullName)).toEqual(["ada-gh/shop"]);
    expect((await store.query(orgCollection(OTHER_ORG, "repositories"))).map((r) => r.data.fullName)).toEqual(["oscar-corp/api"]);
    expect((await store.query(orgCollection(OTHER_ORG, "githubConnections"))).map((c) => c.data.githubLogin)).toEqual(["oscar-gh"]);
  });
});

describe("identity checks, permissions and failures", () => {
  it("refuses a session whose GitHub account didn't match the typed name or email", async () => {
    await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    for (const accountMatch of ["mismatch", "unverified"] as const) {
      const access = accessFor({ githubUserId: "5001", githubLogin: "ada-gh" }, "111", "ghu_code-ada", accountMatch);
      await expect(integrations.listUserAccessibleRepositories(actors.admin, ORG, access)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining(accountMatch === "mismatch" ? "isn't the account you entered" : "Enter your GitHub username instead") });
      await expectCode(integrations.importUserRepositories(actors.admin, ORG, access, { repositories: [{ owner: "ada-gh", name: "shop" }] }), "conflict");
    }
    expect(await store.query(orgCollection(ORG, "repositories"))).toEqual([]);
  });

  it("requires the maintainer role to connect and import; viewers can't", async () => {
    await expectCode(integrations.recordGitHubConnection(actors.viewer, ORG, { githubUserId: "5009", githubLogin: "vic-gh" }, "111"), "permission-denied");
    const access = accessFor({ githubUserId: "5009", githubLogin: "vic-gh" }, "111", "ghu_whatever");
    await expectCode(integrations.listUserAccessibleRepositories(actors.viewer, ORG, access), "permission-denied");
  });

  it("explains missing App permissions and GitHub failures per repository, and pages through long lists", async () => {
    sim.world.installations.get(111)!.repos = Array.from({ length: 55 }, (_, i) => `ada-gh/r${i}`);
    for (let i = 0; i < 55; i++) sim.world.repos.set(`ada-gh/r${i}`, { id: 8000 + i, owner: "ada-gh", name: `r${i}`, private: i % 2 === 0, files: {} });
    sim.world.users.get("code-max")!.repos = ["ada-gh/r1", "ada-gh/r54"];
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    const first = await integrations.listUserAccessibleRepositories(actors.admin, ORG, ada, 1);
    expect(first).toMatchObject({ totalCount: 55, nextPage: 2 });
    expect((await integrations.listUserAccessibleRepositories(actors.admin, ORG, ada, 2)).items).toHaveLength(5);
    expect((await integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max)).items.map((r) => r.fullName)).toEqual(["ada-gh/r1", "ada-gh/r54"]);
    // The App lost its permission on GitHub: refused with the reason, nothing stored.
    sim.world.failRepoCalls = 403;
    const refused = await integrations.importUserRepositories(actors.maintainer, ORG, max, { repositories: [{ owner: "ada-gh", name: "r1" }] });
    expect(refused.results[0]).toMatchObject({ status: "failed", message: expect.stringContaining("doesn't have the permissions it needs") });
    sim.world.failRepoCalls = null;
    sim.world.failUserRepoCalls = 502;
    await expect(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max)).rejects.toMatchObject({ code: "unavailable", message: "GitHub is unavailable right now. Try again shortly." });
    expect(await store.query(orgCollection(ORG, "repositories"))).toEqual([]);
  });
});

describe("revoked authorization and safe disconnection", () => {
  it("records an authorization revoked on GitHub for that person only", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    await revokeUserToken(options(), "ghu_code-max");
    await expect(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max)).rejects.toMatchObject({ code: "unavailable", reason: "provider_auth" });
    expect((await integrations.myGitHubConnection(actors.maintainer, ORG))!.status).toBe("revoked");
    // Ada is unaffected.
    expect((await integrations.listUserAccessibleRepositories(actors.admin, ORG, ada)).items.length).toBe(2);
    expect((await integrations.myGitHubConnection(actors.admin, ORG))!.status).toBe("connected");
  });

  it("disconnects one person's GitHub account without touching repositories, scans or others", async () => {
    const ada = await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    await integrations.importUserRepositories(actors.maintainer, ORG, max, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    const shopId = repositoryIdFor("github", "ada-gh", "shop");
    const scanned = store.batch();
    scanned.update(services.repos.repositories.ref(ORG, shopId), { lastScanId: "scan-7" });
    await scanned.commit();

    await integrations.disconnectGitHubAccount(actors.maintainer, ORG);
    expect((await integrations.myGitHubConnection(actors.maintainer, ORG))!.status).toBe("disconnected");
    await expectCode(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max), "conflict");
    expect((await services.repos.repositories.get(ORG, shopId))!.data).toMatchObject({ status: "active", lastScanId: "scan-7" });
    expect((await integrations.getIntegration(ORG))!.data.status).toBe("active");
    expect((await integrations.listUserAccessibleRepositories(actors.admin, ORG, ada)).items.length).toBe(2);
    // Reconnecting later works, as the same person.
    const again = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    expect((await integrations.listUserAccessibleRepositories(actors.maintainer, ORG, again)).items.map((r) => r.fullName)).toEqual(["ada-gh/shop"]);
  });

  it("disconnecting GitHub for the organization ends every member's connection, keeping repositories", async () => {
    await signInWithGitHub("code-ada", actors.admin, ORG, "111");
    const max = await signInWithGitHub("code-max", actors.maintainer, ORG, "111");
    await integrations.importUserRepositories(actors.maintainer, ORG, max, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    await integrations.disconnectGitHub(actors.admin, ORG);
    expect((await integrations.myGitHubConnection(actors.admin, ORG))!.status).toBe("disconnected");
    expect((await integrations.myGitHubConnection(actors.maintainer, ORG))!.status).toBe("disconnected");
    await expectCode(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, max), "conflict");
    expect((await services.repos.repositories.get(ORG, repositoryIdFor("github", "ada-gh", "shop")))!.data.status).toBe("disconnected");
  });
});
