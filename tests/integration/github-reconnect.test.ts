// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installationClaimDoc, orgCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { ServiceError } from "@/domain/organizations/errors";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { GitHubUserAccess } from "@/lib/integrations/github/user-access";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * The failure seen on the Repositories page ("Connecting GitHub failed",
 * status Disconnected) and the recovery, end to end: production provider, App
 * auth, install-flow check and integration service against the simulated
 * GitHub API (never real GitHub), Firestore in memory.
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
const shopId = repositoryIdFor("github", "ada-gh", "shop");
const blogId = repositoryIdFor("github", "ada-gh", "blog");

/** The install callback's two steps: verify the user (OAuth code), then link as the App (App JWT). */
async function connect(org = ORG, actor = actors.admin) {
  const verified = await verifyInstallationAccess(options(), "code-ada", "111");
  if (!verified) throw new Error("not authorized");
  const { accessToken, ...identity } = verified;
  const integration = await integrations.completeGitHubInstallation(actor, org, "111", identity);
  // As the callback does after a verified, matching sign-in: link the GitHub account to this Firebase user.
  await integrations.recordGitHubConnection(actor, org, identity, "111");
  return { integration, access: new GitHubUserAccess(identity, "111", { apiUrl: "https://api.github.com", token: accessToken!, fetchImpl: sim.fetchImpl }) };
}
const failureOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e as ServiceError,
  );

beforeEach(() => {
  sim = simulatedGitHub();
  const auth = new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl });
  provider = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: sim.fetchImpl, sleep: async () => undefined });
  const seeded = setup();
  store = seeded.store;
  services = createDomainServices(store);
  integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
});

describe("reconnecting after Disconnect GitHub", () => {
  it("fails with the real cause while GitHub rejects the App key, then reconnects without duplicates and keeps scan history", async () => {
    // Connected and imported, with a scan recorded.
    const { access } = await connect();
    await integrations.importUserRepositories(actors.admin, ORG, access, { repositories: [{ owner: "ada-gh", name: "shop" }, { owner: "ada-gh", name: "blog" }] });
    const scanned = store.batch();
    scanned.update(services.repos.repositories.ref(ORG, shopId), { lastScanId: "scan-1", flagCount: 3, openFindingCount: 2 });
    await scanned.commit();

    // Disconnect GitHub: status removed, repositories kept (disconnected) with their history.
    await integrations.disconnectGitHub(actors.admin, ORG);
    expect((await integrations.getIntegration(ORG))!.data.status).toBe("removed");
    expect((await services.repos.repositories.get(ORG, shopId))!.data).toMatchObject({ status: "disconnected", lastScanId: "scan-1", flagCount: 3 });

    // Reconnect while GitHub doesn't accept the App's private key (rotated or deleted): the user step passes,
    // the App step fails with a classified reason instead of a generic failure, and nothing changes.
    sim.world.rejectAppJwt = true;
    const failure = await failureOf(connect());
    expect(failure).toBeInstanceOf(ServiceError);
    expect(failure).toMatchObject({ reason: "provider_auth", providerStatus: 401 });
    expect(failure.message).not.toMatch(/eyJ|BEGIN|ghu_/);
    expect((await integrations.getIntegration(ORG))!.data.status).toBe("removed");
    expect(await store.get(installationClaimDoc("111"))).toBeNull();

    // With a key GitHub accepts, the reconnect is verified by GitHub and the same records come back.
    sim.world.rejectAppJwt = false;
    const again = await connect();
    expect(again.integration).toMatchObject({ status: "active", installationId: "111", accountLogin: "ada-gh" });
    const listed = await integrations.listUserAccessibleRepositories(actors.admin, ORG, again.access);
    expect(listed.items.map((r) => [r.fullName, r.connected])).toEqual([
      ["ada-gh/shop", false],
      ["ada-gh/blog", false],
    ]);
    const { results } = await integrations.importUserRepositories(actors.admin, ORG, again.access, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    expect(results).toEqual([{ fullName: "ada-gh/shop", status: "imported", repositoryId: shopId }]);
    // Same document (no duplicate), history kept, audited as a reconnect.
    const repos = await store.query(orgCollection(ORG, "repositories"));
    expect(repos.map((r) => r.id).sort()).toEqual([blogId, shopId].sort());
    expect((await services.repos.repositories.get(ORG, shopId))!.data).toMatchObject({ status: "active", lastScanId: "scan-1", flagCount: 3, openFindingCount: 2 });
    expect((await services.repos.repositories.get(ORG, blogId))!.data.status).toBe("disconnected");
    const reconnected = (await store.query(orgCollection(ORG, "auditLogs"))).filter((a) => a.data.action === "repository.connected").map((a) => a.data.metadata.reconnected);
    expect(reconnected).toContain(true);
  });
});

describe("installation and API failures are classified, never shown as connected", () => {
  it("an uninstalled App: installation_unknown (404)", async () => {
    sim.world.installations.delete(111);
    sim.world.users.get("code-ada")!.installations = [111]; // the user still lists it (stale), GitHub's App API doesn't
    await expect(integrations.completeGitHubInstallation(actors.admin, ORG, "111", { githubUserId: "5001", githubLogin: "ada-gh" })).rejects.toMatchObject({ reason: "provider_not_found", providerStatus: 404 });
    expect(await integrations.getIntegration(ORG)).toBeNull();
  });

  it("a suspended installation is refused", async () => {
    sim.world.installations.get(111)!.suspended = true;
    await expect(connect()).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("suspended") });
  });

  it("an installation removed on GitHub after connecting is recorded as such, and listing stops", async () => {
    const { access } = await connect();
    sim.world.installations.delete(111);
    await expect(integrations.listUserAccessibleRepositories(actors.admin, ORG, access)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("uninstalled") });
    expect((await integrations.getIntegration(ORG))!.data.status).toBe("removed");
  });

  it("network failures: github unavailable, with nothing linked", async () => {
    const offline = sim.fetchImpl;
    sim.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/app/installations/111")) throw new TypeError("fetch failed");
      return offline(input, init);
    }) as typeof fetch;
    provider = new GitHubRepositoryProvider({
      apiUrl: "https://api.github.com",
      auth: new GitHubAppAuth({ appId: "1234", privateKey, apiUrl: "https://api.github.com", fetchImpl: sim.fetchImpl }),
      fetchImpl: sim.fetchImpl,
      sleep: async () => undefined,
    });
    const failure = await failureOf(integrations.completeGitHubInstallation(actors.admin, ORG, "111", { githubUserId: "5001", githubLogin: "ada-gh" }));
    expect(failure.reason).toBe("provider_unavailable");
    expect(await integrations.getIntegration(ORG)).toBeNull();
  });

  it("keeps organizations isolated: an installation linked to one organization can't be linked to another", async () => {
    const { access } = await connect();
    await integrations.importUserRepositories(actors.admin, ORG, access, { repositories: [{ owner: "ada-gh", name: "shop" }] });
    await expect(integrations.completeGitHubInstallation(actors.outsider, OTHER_ORG, "111", { githubUserId: "5002", githubLogin: "oscar-gh" })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("another organization") });
    expect(await store.query(orgCollection(OTHER_ORG, "repositories"))).toEqual([]);
    // Viewers and members of other organizations can't link or import at all.
    await expect(integrations.completeGitHubInstallation(actors.viewer, ORG, "111", null)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(integrations.importUserRepositories(actors.outsider, ORG, access, { repositories: [{ owner: "ada-gh", name: "blog" }] })).rejects.toMatchObject({ code: "permission-denied" });
  });
});
