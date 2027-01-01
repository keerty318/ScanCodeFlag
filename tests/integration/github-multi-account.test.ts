// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installationClaimDoc, orgCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { IntegrationService } from "@/domain/integrations/integration-service";
import { RepositoryIdentityError } from "@/domain/integrations/repository-identity";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { CHECKOUT, simulatedGitHub } from "../support/simulated-github";

/**
 * Two independent GitHub accounts, each with its own ScanCodeFlag
 * organization and GitHub App installation:
 *
 *   ScanCodeFlag ORG       ← Ada (admin)    ← GitHub user ada-gh   → installation 111 on user "ada-gh"
 *   ScanCodeFlag OTHER_ORG ← Oscar (admin)  ← GitHub user oscar-gh → installation 222 on org "oscar-corp"
 *
 * The production GitHub provider, App auth, install-flow check, integration
 * service, scan source and PR gateway run unchanged; only GitHub's HTTP API is
 * simulated (each installation token sees only its own repositories) and
 * Firestore is in memory. No real GitHub account or repository is used.
 */

// ------------------------------------------------------------- wiring (simulated GitHub: tests/support/simulated-github.ts)

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;
let services: ReturnType<typeof createDomainServices>;
let integrations: IntegrationService;

// The production scan source and PR gateway resolve the provider and the store
// through these modules; point them at the simulated GitHub and in-memory store.
vi.mock("@/lib/integrations/registry", () => ({
  getRepositoryProvider: () => provider,
  isProviderConfigured: () => true,
}));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));

const { githubSources } = await import("@/lib/scans");
const { githubGateway } = await import("@/lib/integrations/git-gateway");

const installOptions = () => ({
  webUrl: "https://github.com",
  apiUrl: "https://api.github.com",
  clientId: "Iv1.app",
  clientSecret: "app-secret",
  fetchImpl: sim.fetchImpl,
});
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const repoSnapshot = async (org: string, id: string) =>
  (await services.repos.repositories.get(org, id))!;

/** The callback flow: verify with GitHub who authorized, then link. */
async function connect(
  org: string,
  actor: typeof actors.admin,
  code: string,
  installationId: string,
) {
  const githubUser = await verifyInstallationAccess(installOptions(), code, installationId);
  if (!githubUser) throw Object.assign(new Error("not authorized"), { code: "not_authorized" });
  return integrations.completeGitHubInstallation(actor, org, installationId, githubUser);
}

beforeEach(() => {
  sim = simulatedGitHub();
  const auth = new GitHubAppAuth({
    appId: "1234",
    privateKey,
    apiUrl: "https://api.github.com",
    fetchImpl: sim.fetchImpl,
  });
  provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth,
    fetchImpl: sim.fetchImpl,
    sleep: async () => undefined,
  });
  const ctx = setup();
  store = ctx.store;
  services = ctx.services;
  integrations = new IntegrationService(
    store,
    services.repos,
    services.repositories,
    () => provider,
  );
});

// ------------------------------------------------------------------ tests

describe("two GitHub accounts, two organizations", () => {
  it("links each installation only for a GitHub user who can access it, and records who authorized", async () => {
    // Oscar can't link Ada's installation: GitHub doesn't list it for him.
    expect(await verifyInstallationAccess(installOptions(), "code-oscar", "111")).toBeNull();

    const ada = await connect(ORG, actors.admin, "code-ada", "111");
    const oscar = await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");
    expect(ada).toMatchObject({
      installationId: "111",
      accountLogin: "ada-gh",
      accountType: "User",
      authorizedBy: { githubUserId: "5001", githubLogin: "ada-gh" },
      connectedBy: actors.admin.uid,
    });
    // User identity and installation identity differ: oscar-gh authorized an install on org oscar-corp.
    expect(oscar).toMatchObject({
      installationId: "222",
      accountLogin: "oscar-corp",
      accountType: "Organization",
      authorizedBy: { githubUserId: "5002", githubLogin: "oscar-gh" },
    });

    // Stored records carry no token of any kind.
    const stored = await services.repos.integrations.get(ORG, "github");
    expect(JSON.stringify(stored)).not.toMatch(/ghu_|ghs_|token|secret/i);
    // Even with a valid GitHub authorization, an installation stays bound to one organization.
    await expectCode(
      integrations.completeGitHubInstallation(actors.outsider, OTHER_ORG, "111", {
        githubUserId: "5002",
        githubLogin: "oscar-gh",
      }),
      "conflict",
    );
    // Only admins of the organization can link.
    await expectCode(
      integrations.completeGitHubInstallation(actors.maintainer, ORG, "111"),
      "permission-denied",
    );
  });

  it("lists and imports only repositories the organization's own installation can access", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");

    const adaList = await integrations.listAvailableRepositories(actors.admin, ORG);
    const oscarList = await integrations.listAvailableRepositories(actors.outsider, OTHER_ORG);
    expect(adaList.items.map((r) => r.fullName).sort()).toEqual(["ada-gh/blog", "ada-gh/shop"]);
    expect(oscarList.items.map((r) => r.fullName)).toEqual(["oscar-corp/api"]);
    // Each listing used its own installation's token.
    const listingTokens = sim.world.calls
      .filter((c) => c.path === "/installation/repositories")
      .map((c) => c.token);
    expect(listingTokens).toEqual(["ghs_inst_111", "ghs_inst_222"]);

    // Ada's organization can't import Oscar's private repository: her installation can't see it.
    await expectCode(
      integrations.connectRepository(actors.admin, ORG, { owner: "oscar-corp", name: "api" }),
      "not-found",
    );
    // Oscar can't import into Ada's organization, and viewers can't import at all.
    await expectCode(
      integrations.connectRepository(actors.outsider, ORG, { owner: "ada-gh", name: "shop" }),
      "permission-denied",
    );
    await expectCode(
      integrations.connectRepository(actors.viewer, ORG, { owner: "ada-gh", name: "shop" }),
      "permission-denied",
    );

    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });
    const repo = (await repoSnapshot(ORG, repositoryId)).data;
    expect(repo).toMatchObject({
      organizationId: ORG,
      provider: "github",
      fullName: "ada-gh/shop",
      externalId: "9001",
      visibility: "private",
    });
    expect(await services.repos.repositories.get(OTHER_ORG, repositoryId)).toBeNull();
  });

  it("scans read the selected repository through its organization's installation", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });

    const source = await githubSources.open(ORG, await repoSnapshot(ORG, repositoryId), "main");
    expect((await source.listFiles()).map((f) => f.path)).toEqual(["src/pay.ts"]);
    expect(await source.readFile("src/pay.ts")).toBe(CHECKOUT);
    const repoCalls = sim.world.calls.filter((c) => c.path.startsWith("/repos/"));
    expect(new Set(repoCalls.map((c) => c.token))).toEqual(new Set(["ghs_inst_111"]));

    // Another organization's members can't start a scan of it.
    await expectCode(
      services.scans.start(actors.outsider, ORG, { repositoryId }),
      "permission-denied",
    );
    await expectCode(
      services.scans.start(actors.viewer, ORG, { repositoryId }),
      "permission-denied",
    );
  });

  it("pull requests use the installation of the repository's organization", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });
    const resolved = await githubGateway(store).forRepository(
      ORG,
      await repoSnapshot(ORG, repositoryId),
    );
    expect(resolved.connection).toEqual({ provider: "github", installationId: "111" });
    expect(resolved.repo).toEqual({ owner: "ada-gh", name: "shop" });
    // Without an active GitHub connection, the other organization gets nothing.
    await expect(
      githubGateway(store).forRepository(OTHER_ORG, await repoSnapshot(ORG, repositoryId)),
    ).rejects.toThrow(/not connected/);
  });
});

describe("connections and imports are recorded once, with who did them", () => {
  it("re-linking the same installation keeps one integration and one claim", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    await connect(ORG, actors.admin, "code-ada", "111");
    expect(await store.query(orgCollection(ORG, "integrations"))).toHaveLength(1);
    expect((await store.get(installationClaimDoc("111")))!.data.organizationId).toBe(ORG);
  });

  it("records the Firebase UID of the connector and never creates a duplicate repository", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });
    const first = (await repoSnapshot(ORG, repositoryId)).data;
    expect(first).toMatchObject({ createdBy: actors.admin.uid, connectedBy: actors.admin.uid });
    expect(first.connectedAt).toBeInstanceOf(Date);

    await expectCode(
      integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" }),
      "conflict",
    );
    // Disconnect and reconnect: same record, history kept.
    await integrations.disconnectRepository(actors.admin, ORG, repositoryId);
    expect(
      (await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" }))
        .repositoryId,
    ).toBe(repositoryId);
    const repos = (await store.query(orgCollection(ORG, "repositories"))).filter(
      (r) => r.data.fullName === "ada-gh/shop",
    );
    expect(repos).toHaveLength(1);
    expect(repos[0]!.data).toMatchObject({
      status: "active",
      createdBy: actors.admin.uid,
      connectedBy: actors.admin.uid,
      createdAt: first.createdAt,
    });
  });
});

describe("branch selection", () => {
  async function imported() {
    await connect(ORG, actors.admin, "code-ada", "111");
    await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");
    return (
      await integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" })
    ).repositoryId;
  }

  it("tracks only branches that exist on GitHub, and scans can then target them", async () => {
    const repositoryId = await imported();
    // The default branch is implied; names are checked against GitHub, including ones with slashes.
    expect(
      await integrations.setTrackedBranches(actors.admin, ORG, repositoryId, {
        branches: ["develop", "feature/new-checkout", "main"],
      }),
    ).toEqual({
      trackedBranches: ["develop", "feature/new-checkout"],
    });
    expect((await repoSnapshot(ORG, repositoryId)).data.trackedBranches).toEqual([
      "develop",
      "feature/new-checkout",
    ]);
    expect(
      await services.scans.start(actors.maintainer, ORG, {
        repositoryId,
        branch: "feature/new-checkout",
      }),
    ).toMatchObject({ created: true });

    // A branch that doesn't exist is refused and nothing changes.
    await expectCode(
      integrations.setTrackedBranches(actors.admin, ORG, repositoryId, {
        branches: ["develop", "made-up"],
      }),
      "invalid-argument",
    );
    expect((await repoSnapshot(ORG, repositoryId)).data.trackedBranches).toEqual([
      "develop",
      "feature/new-checkout",
    ]);
    await expectCode(
      services.scans.start(actors.maintainer, ORG, { repositoryId, branch: "made-up" }),
      "invalid-argument",
    );

    // Clearing goes back to the default branch only.
    expect(
      await integrations.setTrackedBranches(actors.admin, ORG, repositoryId, { branches: [] }),
    ).toEqual({ trackedBranches: [] });
  });

  it("reads a branch whose name contains a slash through the production scan source", async () => {
    const repositoryId = await imported();
    const source = await githubSources.open(ORG, await repoSnapshot(ORG, repositoryId), "feature/new-checkout");
    expect((await source.listFiles()).map((f) => f.path)).toEqual(["src/pay.ts"]);
    expect(await source.readFile("src/pay.ts")).toBe(CHECKOUT);
    const paths = sim.world.calls.map((c) => c.path);
    expect(paths).toContain("/repos/ada-gh/shop/git/ref/heads/feature/new-checkout");
    expect(paths.filter((p) => /%2f/i.test(p))).toEqual([]);
  });

  it("is admin-only and organization-scoped", async () => {
    const repositoryId = await imported();
    await expectCode(
      integrations.setTrackedBranches(actors.maintainer, ORG, repositoryId, {
        branches: ["develop"],
      }),
      "permission-denied",
    );
    await expectCode(
      integrations.setTrackedBranches(actors.viewer, ORG, repositoryId, { branches: ["develop"] }),
      "permission-denied",
    );
    await expectCode(
      integrations.setTrackedBranches(actors.outsider, ORG, repositoryId, {
        branches: ["develop"],
      }),
      "permission-denied",
    );
    // Oscar, admin of his own organization, can't reach Ada's repository through it.
    await expectCode(
      integrations.setTrackedBranches(actors.outsider, OTHER_ORG, repositoryId, {
        branches: ["develop"],
      }),
      "not-found",
    );
    await expectCode(
      integrations.setTrackedBranches(actors.admin, ORG, repositoryId, { branches: ["../evil"] }),
      "invalid-argument",
    );
    expect((await repoSnapshot(ORG, repositoryId)).data.trackedBranches).toEqual([]);
  });
});

describe("GitHub failures surface as clear errors", () => {
  it.each([
    [403, "permission-denied", /doesn't have permission/],
    [404, "not-found", /can't access it/],
    [503, "unavailable", /unavailable/],
  ])("HTTP %s on a repository call → %s", async (status, code, message) => {
    await connect(ORG, actors.admin, "code-ada", "111");
    sim.world.failRepoCalls = status;
    await expect(
      integrations.connectRepository(actors.admin, ORG, { owner: "ada-gh", name: "shop" }),
    ).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
    expect(
      await services.repos.repositories.get(ORG, repositoryIdFor("github", "ada-gh", "shop")),
    ).toBeNull();
  });
});

describe("repository identity", () => {
  it("refuses to scan, open PRs for, or refresh a name that now points to a different repository", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });
    // ada-gh/shop is deleted and re-created: same name, new GitHub id.
    sim.world.repos.get("ada-gh/shop")!.id = 9999;
    const snapshot = await repoSnapshot(ORG, repositoryId);

    await expect(githubSources.open(ORG, snapshot, "main")).rejects.toMatchObject({
      code: "REPOSITORY_IDENTITY_CHANGED",
    });
    await expect(githubGateway(store).forRepository(ORG, snapshot)).rejects.toBeInstanceOf(
      RepositoryIdentityError,
    );
    await expectCode(
      integrations.refreshRepository(actors.maintainer, ORG, repositoryId),
      "conflict",
    );
    expect((await repoSnapshot(ORG, repositoryId)).data.externalId).toBe("9001");
  });
});

describe("revoked and suspended access", () => {
  it("detects an uninstall on GitHub, records it, and leaves other organizations alone", async () => {
    await connect(ORG, actors.admin, "code-ada", "111");
    await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");
    const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
      owner: "ada-gh",
      name: "shop",
    });

    sim.world.installations.delete(111);
    await expect(integrations.listAvailableRepositories(actors.admin, ORG)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/uninstalled/),
    });
    expect((await services.repos.integrations.get(ORG, "github"))!.data.status).toBe("removed");
    expect(await store.get(installationClaimDoc("111"))).toBeNull();
    const audit = (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data);
    expect(audit).toContainEqual(
      expect.objectContaining({
        action: "integration.disconnected",
        metadata: expect.objectContaining({ reason: "uninstalled_on_github" }),
      }),
    );

    // Scans and PRs stop instead of using stale access; the repository record is kept.
    await expect(
      githubSources.open(ORG, await repoSnapshot(ORG, repositoryId), "main"),
    ).rejects.toMatchObject({ code: "INTEGRATION_DISCONNECTED" });
    expect((await repoSnapshot(ORG, repositoryId)).data.status).toBe("active");
    // The other organization is unaffected.
    expect(
      (await integrations.listAvailableRepositories(actors.outsider, OTHER_ORG)).items,
    ).toHaveLength(1);

    // Reinstalling (a new installation id) reconnects the same organization.
    sim.world.installations.set(333, {
      account: "ada-gh",
      type: "User",
      suspended: false,
      repos: ["ada-gh/shop"],
    });
    sim.world.users.get("code-ada")!.installations = [333];
    await connect(ORG, actors.admin, "code-ada", "333");
    const source = await githubSources.open(ORG, await repoSnapshot(ORG, repositoryId), "main");
    expect(await source.readFile("src/pay.ts")).toBe(CHECKOUT);
  });

  it("records a suspension instead of reporting a missing repository", async () => {
    await connect(OTHER_ORG, actors.outsider, "code-oscar", "222");
    sim.world.installations.get(222)!.suspended = true;
    await expect(
      integrations.connectRepository(actors.outsider, OTHER_ORG, {
        owner: "oscar-corp",
        name: "api",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/suspended/) });
    expect((await services.repos.integrations.get(OTHER_ORG, "github"))!.data.status).toBe(
      "suspended",
    );
    expect(await store.get(installationClaimDoc("222"))).not.toBeNull();
    expect(
      await services.repos.repositories.get(
        OTHER_ORG,
        repositoryIdFor("github", "oscar-corp", "api"),
      ),
    ).toBeNull();
  });
});
