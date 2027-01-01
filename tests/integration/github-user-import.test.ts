// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { GitHubUserAccess, revokeUserToken } from "@/lib/integrations/github/user-access";
import { authorizeGitHubUser } from "@/lib/integrations/github/user-authorization";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * Importing repositories as the GitHub user who authenticated: the production
 * provider, user-token client and integration service against the simulated
 * GitHub API (no real GitHub), with Firestore in memory.
 *
 *   ORG       ← Ada (admin)   ← GitHub user ada-gh   → installation 111 (ada-gh/shop private, ada-gh/blog)
 *   OTHER_ORG ← Oscar (admin) ← GitHub user oscar-gh → installation 222 (oscar-corp/api)
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;
let services: ReturnType<typeof createDomainServices>;
let integrations: IntegrationService;

vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));

const options = () => ({ webUrl: "https://github.com", apiUrl: "https://api.github.com", clientId: "Iv1.app", clientSecret: "app-secret", fetchImpl: sim.fetchImpl });
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

/** The install callback: verify, link (identity only), keep the token for the session. */
async function install(org: string, actor: typeof actors.admin, code: string, installationId: string) {
  const verified = (await verifyInstallationAccess(options(), code, installationId))!;
  await integrations.completeGitHubInstallation(actor, org, installationId, verified);
  return verified;
}
/** The authorize callback: who the user is on GitHub, and that they can access the installation. */
async function authorize(code: string, installationId: string, as: { actor: typeof actors.admin; org: string } | null = { actor: actors.admin, org: ORG }) {
  const result = await authorizeGitHubUser(options(), code, installationId);
  // As the callback does: link the verified GitHub account to this Firebase user (identity only).
  if (result.token && as) await integrations.recordGitHubConnection(as.actor, as.org, result.identity, installationId);
  return { result, access: result.token ? new GitHubUserAccess(result.identity, installationId, { apiUrl: "https://api.github.com", token: result.token, fetchImpl: sim.fetchImpl }) : null };
}

beforeEach(async () => {
  sim = simulatedGitHub();
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  const seeded = setup();
  store = seeded.store;
  services = createDomainServices(store);
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  await install(ORG, actors.admin, "code-ada", "111");
  await install(OTHER_ORG, actors.outsider, "code-oscar", "222");
});

describe("successful GitHub authorization", () => {
  it("identifies the authenticated account from GitHub and keeps no token in Firestore", async () => {
    const { result, access } = await authorize("code-ada", "111");
    expect(result.identity).toEqual({ githubUserId: "5001", githubLogin: "ada-gh" });
    expect(access).not.toBeNull();
    expect(JSON.stringify([...store.docs.values()])).not.toMatch(/ghu_/);
    // The linked integration records who authorized, never the token.
    const integration = (await integrations.getIntegration(ORG))!.data;
    expect(integration.authorizedBy).toEqual({ githubUserId: "5001", githubLogin: "ada-gh" });
  });

  it("revokes the token at once when the user can't access the organization's installation", async () => {
    const { result } = await authorize("code-oscar", "111");
    expect(result.token).toBeNull();
    expect(sim.world.revokedTokens).toEqual(["ghu_code-oscar"]);
  });

  it("revokes a session token on request; GitHub then refuses it", async () => {
    const { access } = await authorize("code-ada", "111");
    expect(await revokeUserToken(options(), "ghu_code-ada")).toBe(true);
    await expectCode(integrations.listUserAccessibleRepositories(actors.admin, ORG, access!), "unavailable");
  });
});

describe("listing the repositories the authenticated user may import", () => {
  it("lists only repositories the user can access through the installation, private ones included", async () => {
    const { access } = await authorize("code-ada", "111");
    const page = await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!);
    expect(page.githubLogin).toBe("ada-gh");
    expect(page.items.map((r) => [r.fullName, r.visibility, r.connected])).toEqual([
      ["ada-gh/shop", "private", false],
      ["ada-gh/blog", "public", false],
    ]);
    // The user can't access ada-gh/blog personally: GitHub doesn't list it.
    sim.world.users.get("code-ada")!.repos = ["ada-gh/shop"];
    expect((await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!)).items.map((r) => r.fullName)).toEqual(["ada-gh/shop"]);
  });

  it("reports an account with no accessible repositories as an empty list", async () => {
    sim.world.users.get("code-ada")!.repos = [];
    const { access } = await authorize("code-ada", "111");
    expect(await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!)).toMatchObject({ items: [], nextPage: null, totalCount: 0 });
  });

  it("pages through large lists, and reports API failures without details", async () => {
    sim.world.installations.get(111)!.repos = Array.from({ length: 60 }, (_, i) => `ada-gh/r${i}`);
    for (let i = 0; i < 60; i++) sim.world.repos.set(`ada-gh/r${i}`, { id: 7000 + i, owner: "ada-gh", name: `r${i}`, private: i % 2 === 0, files: {} });
    const { access } = await authorize("code-ada", "111");
    const first = await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!, 1);
    expect(first).toMatchObject({ nextPage: 2, totalCount: 60 });
    expect(first.items).toHaveLength(50);
    const second = await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!, 2);
    expect(second.items.map((r) => r.fullName)).toEqual(Array.from({ length: 10 }, (_, i) => `ada-gh/r${50 + i}`));
    expect(second.nextPage).toBeNull();

    sim.world.failUserRepoCalls = 500;
    const failure = integrations.listUserAccessibleRepositories(actors.admin, ORG, access!);
    await expect(failure).rejects.toMatchObject({ code: "unavailable", message: "GitHub is unavailable right now. Try again shortly." });
  });

  it("refuses viewers, other members using someone else's session, and a session for another installation", async () => {
    const { access } = await authorize("code-ada", "111");
    await expectCode(integrations.listUserAccessibleRepositories(actors.viewer, ORG, access!), "permission-denied");
    // A maintainer may import, but only with their own connected GitHub account: Ada's session isn't theirs.
    await expectCode(integrations.listUserAccessibleRepositories(actors.maintainer, ORG, access!), "conflict");
    // Ada's session (installation 111) can't list OTHER_ORG's installation (222), even for its admin.
    await expectCode(integrations.listUserAccessibleRepositories(actors.outsider, OTHER_ORG, access!), "conflict");
  });
});

describe("importing the selected repositories", () => {
  it("imports the selection with metadata only, and shows it on the Repositories page data", async () => {
    const { access } = await authorize("code-ada", "111");
    const { results } = await integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: [{ owner: "ada-gh", name: "shop" }, { owner: "ada-gh", name: "blog" }] });
    expect(results).toEqual([
      { fullName: "ada-gh/shop", status: "imported", repositoryId: repositoryIdFor("github", "ada-gh", "shop") },
      { fullName: "ada-gh/blog", status: "imported", repositoryId: repositoryIdFor("github", "ada-gh", "blog") },
    ]);
    const shop = (await services.repos.repositories.get(ORG, repositoryIdFor("github", "ada-gh", "shop")))!.data;
    expect(shop).toMatchObject({ owner: "ada-gh", name: "shop", defaultBranch: "main", visibility: "private", status: "active", externalId: "9001", connectedBy: actors.admin.uid });
    // Nothing was written to GitHub, and no token or secret was stored.
    expect(sim.world.writes).toEqual([]);
    expect(JSON.stringify([...store.docs.values()])).not.toMatch(/ghu_|ghs_|BEGIN .*PRIVATE KEY/);
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).find((a) => a.data.action === "repositories.imported")!.data;
    expect(audit.metadata).toMatchObject({ githubLogin: "ada-gh", imported: 2, alreadyConnected: 0, failed: 0 });
  });

  it("refuses repositories the user can't access, or the installation can't, whatever the client sends", async () => {
    sim.world.users.get("code-ada")!.repos = ["ada-gh/shop"];
    const { access } = await authorize("code-ada", "111");
    const { results } = await integrations.importUserRepositories(actors.admin, ORG, access!, {
      repositories: [
        { owner: "ada-gh", name: "blog" }, // in the installation, but not accessible to this user
        { owner: "oscar-corp", name: "api" }, // another account's repository: knowing its name grants nothing
        { owner: "torvalds", name: "linux" }, // public, but not in the installation
      ],
    });
    expect(results).toEqual([
      { fullName: "ada-gh/blog", status: "failed", message: "Your GitHub account @ada-gh can't access ada-gh/blog through the GitHub App." },
      { fullName: "oscar-corp/api", status: "failed", message: "Your GitHub account @ada-gh can't access oscar-corp/api through the GitHub App." },
      { fullName: "torvalds/linux", status: "failed", message: "Your GitHub account @ada-gh can't access torvalds/linux through the GitHub App." },
    ]);
    expect((await store.query(orgCollection(ORG, "repositories"))).length).toBe(0);
  });

  it("refuses a repository the installation lost access to, and explains missing App permissions", async () => {
    const { access } = await authorize("code-ada", "111");
    // The user token still sees it, but the App installation no longer does (repository removed from the installation).
    const user = new GitHubUserAccess(access!.identity, "111", { apiUrl: "https://api.github.com", token: "ghu_code-ada", fetchImpl: sim.fetchImpl });
    sim.world.installations.get(111)!.repos = ["ada-gh/blog"];
    vi.spyOn(user, "getRepository").mockResolvedValueOnce({ externalId: "9001", owner: "ada-gh", name: "shop", fullName: "ada-gh/shop", url: "", defaultBranch: "main", visibility: "private", primaryLanguage: null, archived: false, description: null, updatedAt: null });
    expect((await integrations.importUserRepositories(actors.admin, ORG, user, { repositories: [{ owner: "ada-gh", name: "shop" }] })).results).toEqual([
      { fullName: "ada-gh/shop", status: "failed", message: 'The GitHub App installation can\'t access ada-gh/shop. Grant it access on GitHub ("Manage repository access"), then try again.' },
    ]);

    sim.world.failRepoCalls = 403;
    expect((await integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: [{ owner: "ada-gh", name: "blog" }] })).results[0]).toMatchObject({ status: "failed", message: expect.stringContaining("doesn't have the permissions it needs") });
  });

  it("reports repositories that are already connected instead of importing them twice", async () => {
    const { access } = await authorize("code-ada", "111");
    await integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    const again = await integrations.importUserRepositories(actors.admin, ORG, access!, {
      repositories: [{ owner: "ada-gh", name: "shop" }, { owner: "ADA-GH", name: "SHOP" }, { owner: "ada-gh", name: "blog" }],
    });
    expect(again.results.map((r) => [r.fullName, r.status])).toEqual([
      ["ada-gh/shop", "already_connected"],
      ["ada-gh/blog", "imported"],
    ]);
    expect((await store.query(orgCollection(ORG, "repositories"))).length).toBe(2);
    const listed = await integrations.listUserAccessibleRepositories(actors.admin, ORG, access!);
    expect(listed.items.every((r) => r.connected)).toBe(true);
  });

  it("keeps organizations isolated", async () => {
    const ada = (await authorize("code-ada", "111")).access!;
    const oscar = (await authorize("code-oscar", "222", { actor: actors.outsider, org: OTHER_ORG })).access!;
    await integrations.importUserRepositories(actors.admin, ORG, ada, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    // Oscar's session can't import into Ada's organization, and Oscar isn't a member there either.
    await expectCode(integrations.importUserRepositories(actors.outsider, ORG, oscar, { repositories: [{ owner: "oscar-corp", name: "api" }] }), "permission-denied");
    await expectCode(integrations.importUserRepositories(actors.admin, ORG, oscar, { repositories: [{ owner: "oscar-corp", name: "api" }] }), "conflict");
    // Oscar imports into his own organization; neither sees the other's repositories.
    await integrations.importUserRepositories(actors.outsider, OTHER_ORG, oscar, { repositories: [{ owner: "oscar-corp", name: "api" }] });
    expect((await store.query(orgCollection(ORG, "repositories"))).map((r) => r.data.fullName)).toEqual(["ada-gh/shop"]);
    expect((await store.query(orgCollection(OTHER_ORG, "repositories"))).map((r) => r.data.fullName)).toEqual(["oscar-corp/api"]);
  });

  it("validates the selection", async () => {
    const { access } = await authorize("code-ada", "111");
    await expectCode(integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: [] }), "invalid-argument");
    await expectCode(integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: [{ owner: "../etc", name: "passwd" }] }), "invalid-argument");
    await expectCode(integrations.importUserRepositories(actors.admin, ORG, access!, { repositories: Array.from({ length: 51 }, (_, i) => ({ owner: "ada-gh", name: `r${i}` })) }), "invalid-argument");
    await expectCode(integrations.importUserRepositories(actors.viewer, ORG, access!, { repositories: [{ owner: "ada-gh", name: "shop" }] }), "permission-denied");
  });
});
