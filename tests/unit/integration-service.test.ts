import { beforeEach, describe, expect, it, vi, type Mocked } from "vitest";
import { installationClaimDoc, orgCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import {
  detectLanguagesFromFiles,
  languageForPath,
  languageShares,
  primaryLanguage,
} from "@/domain/integrations/language-detection";
import { IntegrationService, toServiceError } from "@/domain/integrations/integration-service";
import {
  ProviderNotFoundError,
  ProviderRateLimitError,
  type ProviderRepository,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import { actors, ORG, OTHER_ORG, setup } from "../support/seed";

const remote = (overrides: Partial<ProviderRepository> = {}): ProviderRepository => ({
  externalId: "101",
  owner: "acme",
  name: "web",
  fullName: "acme/web",
  url: "https://github.com/acme/web",
  defaultBranch: "main",
  visibility: "private",
  primaryLanguage: "TypeScript",
  archived: false,
  description: null,
  updatedAt: null,
  ...overrides,
});

function fakeProvider(): Mocked<RepositoryProvider> {
  return {
    id: "github",
    getInstallation: vi.fn().mockResolvedValue({
      installationId: "42",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "selected",
      suspended: false,
    }),
    listRepositories: vi
      .fn()
      .mockResolvedValue({
        items: [remote(), remote({ externalId: "102", name: "api", fullName: "acme/api" })],
        nextPage: null,
      }),
    getRepository: vi.fn().mockResolvedValue(remote()),
    listBranches: vi
      .fn()
      .mockResolvedValue({
        items: [{ name: "main", commitSha: "abc", protected: true }],
        nextPage: null,
      }),
    detectLanguages: vi.fn().mockResolvedValue({ TypeScript: 8000, CSS: 2000 }),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    createBranch: vi.fn(),
    commitChanges: vi.fn(),
    createPullRequest: vi.fn(),
    getPullRequest: vi.fn(),
  } as never;
}

let ctx: ReturnType<typeof setup>;
let provider: ReturnType<typeof fakeProvider>;
let service: IntegrationService;

beforeEach(() => {
  ctx = setup();
  provider = fakeProvider();
  service = new IntegrationService(
    ctx.store,
    ctx.services.repos,
    ctx.services.repositories,
    () => provider,
  );
});

const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const connectGitHub = () => service.completeGitHubInstallation(actors.admin, ORG, "42");

describe("GitHub installation", () => {
  it("links an installation for admins: integration metadata, claim and audit entry, no tokens", async () => {
    await connectGitHub();
    const integration = (await service.getIntegration(ORG))!.data;
    expect(integration).toMatchObject({
      organizationId: ORG,
      installationId: "42",
      accountLogin: "acme",
      status: "active",
    });
    expect(JSON.stringify(integration)).not.toMatch(/token|secret/i);
    expect((await ctx.store.get(installationClaimDoc("42")))?.data.organizationId).toBe(ORG);
    const audit = await ctx.store.query(orgCollection(ORG, "auditLogs"));
    expect(audit.map((a) => a.data.action)).toEqual(["integration.connected"]);
  });

  it("forbids non-admins", async () => {
    await expectCode(
      service.completeGitHubInstallation(actors.maintainer, ORG, "42"),
      "permission-denied",
    );
    expect(provider.getInstallation).not.toHaveBeenCalled();
  });

  it("refuses an installation already linked to another organization", async () => {
    await connectGitHub();
    await expectCode(
      service.completeGitHubInstallation(actors.outsider, OTHER_ORG, "42"),
      "conflict",
    );
    await connectGitHub(); // re-linking the same organization is fine
  });

  it("refuses suspended installations and invalid ids", async () => {
    provider.getInstallation.mockResolvedValueOnce({
      installationId: "42",
      accountLogin: "a",
      accountType: "User",
      repositorySelection: "all",
      suspended: true,
    });
    await expectCode(connectGitHub(), "conflict");
    await expectCode(
      service.completeGitHubInstallation(actors.admin, ORG, "42; drop"),
      "invalid-argument",
    );
  });

  it("disconnects GitHub: removes the claim and marks repositories disconnected", async () => {
    await connectGitHub();
    await service.connectRepository(actors.admin, ORG, { owner: "acme", name: "web" });
    expect(await service.disconnectGitHub(actors.admin, ORG)).toEqual({
      repositoriesDisconnected: 1,
    });
    expect((await service.getIntegration(ORG))?.data.status).toBe("removed");
    expect(await ctx.store.get(installationClaimDoc("42"))).toBeNull();
    const repo = await ctx.services.repos.repositories.get(
      ORG,
      repositoryIdFor("github", "acme", "web"),
    );
    expect(repo?.data.status).toBe("disconnected");
  });
});

describe("repositories", () => {
  it("requires GitHub to be connected first", async () => {
    await expectCode(
      service.connectRepository(actors.admin, ORG, { owner: "acme", name: "web" }),
      "conflict",
    );
  });

  it("connects a repository with verified metadata and languages", async () => {
    await connectGitHub();
    const { repositoryId } = await service.connectRepository(actors.admin, ORG, {
      owner: "acme",
      name: "web",
    });
    expect(provider.getRepository).toHaveBeenCalledWith(
      { provider: "github", installationId: "42" },
      { owner: "acme", name: "web" },
    );
    expect((await ctx.services.repos.repositories.get(ORG, repositoryId))?.data).toMatchObject({
      organizationId: ORG,
      externalId: "101",
      defaultBranch: "main",
      visibility: "private",
      language: "TypeScript",
      languages: { TypeScript: 8000, CSS: 2000 },
      status: "active",
    });
  });

  it("rejects inaccessible, archived or malformed repositories and non-admins", async () => {
    await connectGitHub();
    provider.getRepository.mockRejectedValueOnce(new ProviderNotFoundError());
    await expectCode(
      service.connectRepository(actors.admin, ORG, { owner: "acme", name: "secret" }),
      "not-found",
    );
    provider.getRepository.mockResolvedValueOnce(remote({ archived: true }));
    await expectCode(
      service.connectRepository(actors.admin, ORG, { owner: "acme", name: "old" }),
      "conflict",
    );
    await expectCode(
      service.connectRepository(actors.admin, ORG, { owner: "acme", name: "../x" }),
      "invalid-argument",
    );
    await expectCode(
      service.connectRepository(actors.maintainer, ORG, { owner: "acme", name: "web" }),
      "permission-denied",
    );
  });

  it("lists available repositories and marks connected ones", async () => {
    await connectGitHub();
    await service.connectRepository(actors.admin, ORG, { owner: "acme", name: "web" });
    const { items } = await service.listAvailableRepositories(actors.admin, ORG);
    expect(items.map((r) => [r.fullName, r.connected])).toEqual([
      ["acme/web", true],
      ["acme/api", false],
    ]);
  });

  it("refreshes metadata for maintainers, not viewers", async () => {
    await connectGitHub();
    const { repositoryId } = await service.connectRepository(actors.admin, ORG, {
      owner: "acme",
      name: "web",
    });
    provider.getRepository.mockResolvedValueOnce(remote({ defaultBranch: "trunk" }));
    provider.detectLanguages.mockResolvedValueOnce({ Go: 10 });
    await service.refreshRepository(actors.maintainer, ORG, repositoryId);
    expect((await ctx.services.repos.repositories.get(ORG, repositoryId))?.data).toMatchObject({
      defaultBranch: "trunk",
      language: "Go",
      languages: { Go: 10 },
    });
    await expectCode(
      service.refreshRepository(actors.viewer, ORG, repositoryId),
      "permission-denied",
    );
  });

  it("lists branches for viewers, capped at 3 pages", async () => {
    await connectGitHub();
    const { repositoryId } = await service.connectRepository(actors.admin, ORG, {
      owner: "acme",
      name: "web",
    });
    provider.listBranches.mockImplementation(async (_c, _r, page = 1) => ({
      items: [{ name: `b${page}`, commitSha: "x", protected: false }],
      nextPage: page + 1,
    }));
    const result = await service.listBranches(actors.viewer, ORG, repositoryId);
    expect(result.branches.map((b) => b.name)).toEqual(["b1", "b2", "b3"]);
    expect(result.truncated).toBe(true);
    await expectCode(service.listBranches(actors.outsider, ORG, repositoryId), "permission-denied");
  });

  it("turns rate limits into a friendly error with the reset time", async () => {
    await connectGitHub();
    provider.getRepository.mockRejectedValueOnce(
      new ProviderRateLimitError(new Date("2026-03-01T13:30:00Z")),
    );
    await expectCode(
      service.connectRepository(actors.admin, ORG, { owner: "acme", name: "web" }),
      "unavailable",
    );
    expect(() =>
      toServiceError(new ProviderRateLimitError(new Date("2026-03-01T13:30:00Z"))),
    ).toThrow(/1:30:00 PM UTC/);
  });
});

describe("language detection", () => {
  it("maps extensions and ignores vendored or generated files", () => {
    expect(languageForPath("src/app.tsx")).toBe("TypeScript");
    expect(languageForPath("main.go")).toBe("Go");
    expect(languageForPath("node_modules/x/index.js")).toBeNull();
    expect(languageForPath("types.d.ts")).toBeNull();
    expect(languageForPath("Makefile")).toBeNull();
  });

  it("aggregates sizes and picks the primary language", () => {
    const totals = detectLanguagesFromFiles([
      { path: "a.ts", size: 100 },
      { path: "b.py", size: 300 },
      { path: "c.ts", size: 50 },
      { path: "README.md", size: 999 },
    ]);
    expect(totals).toEqual({ TypeScript: 150, Python: 300 });
    expect(primaryLanguage(totals)).toBe("Python");
    expect(languageShares(totals)[0]).toEqual({ language: "Python", share: 300 / 450 });
    expect(primaryLanguage({})).toBeNull();
  });
});
