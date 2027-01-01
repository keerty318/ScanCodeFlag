import { readFileSync } from "node:fs";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import {
  getFirestore,
  Timestamp,
  type DocumentData,
  type Firestore,
} from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { usageAggregatesCollection } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import type { DataStore } from "@/domain/data/store";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import { IntegrationService } from "@/domain/integrations/integration-service";
import {
  ProviderError,
  ProviderValidationError,
  type FileChange,
  type ProviderConnection,
  type ProviderPullRequest,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import { formatInviteCode } from "@/domain/organizations/invite-code";
import { OrganizationService } from "@/domain/organizations/organization-service";
import type { Actor } from "@/domain/organizations/types";
import { syncUserProfile } from "@/domain/organizations/user-profile";
import { flagStateDoc } from "@/domain/scans/artifacts";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import {
  pullRequestIdForPatch,
  type GitProviderGateway,
} from "@/domain/services/pull-request-service";
import { USAGE_COLUMNS } from "@/domain/usage/usage-row";
import { loadDashboard, loadFindingRows, loadRepositoryNames } from "@/lib/dashboard/queries";
import { redactStoredSnippets } from "@/domain/maintenance/redact-stored-snippets";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";
import { createAdminFileStore } from "@/lib/firebase/server/admin-file-store";
import { createAdminOrgStore } from "@/lib/firebase/server/org-store";
import { LocalDirectorySource } from "@/lib/detection/local-directory-source";

const INVENTORY_DIR = "tests/fixtures/sample-repos/flag-inventory";
const INVENTORY_FILES: Record<string, string> = {};

/**
 * End-to-end persistence against the Firestore and Storage emulators: the
 * production services and stores, the real scan worker, detection, analysis
 * and patch engine. Only GitHub's HTTP side is replaced (FakeGitHub). Every
 * assertion reads records back through a separate Firestore client, as a page
 * reload would. Run with `npm run test:emulator`.
 */

const PROJECT_ID = "demo-feature-flags";
const BUCKET = `${PROJECT_ID}.appspot.com`;
const RUN = Date.now().toString(36);
const SECRET = "sk-live-0123456789abcdef";
const DAY_MS = 24 * 3600 * 1000;

const actor = (name: string): Actor => ({
  uid: `${name}-${RUN}`,
  email: `${name}-${RUN}@acme.dev`,
  displayName: name,
});
const admin = actor("ada");
const maintainer = actor("max");
const reviewer = actor("mia");
const viewer = actor("vic");
const outsider = actor("oscar");

const FILES: Record<string, string> = {
  "src/checkout.ts": [
    'import { isEnabled } from "./flags";',
    'import { newCheckout, oldCheckout } from "./impl";',
    "",
    "export function checkout() {",
    '  if (isEnabled("new_checkout")) {',
    "    newCheckout();",
    "  } else {",
    "    oldCheckout();",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/beta.ts": [
    'import { isEnabled } from "./flags";',
    "",
    `export const client = () => (isEnabled("beta_api") ? { apiKey: "${SECRET}" } : null);`,
    "",
  ].join("\n"),
};

// ------------------------------------------------------------- fake GitHub

/** GitHub's side only: installation, repository metadata, refs, commits and PRs, in memory. */
class FakeGitHub implements RepositoryProvider {
  readonly id = "github" as const;
  branches = new Map([["main", "a1b2c3d4".padEnd(40, "0")]]);
  pulls: ProviderPullRequest[] = [];
  commits: FileChange[][] = [];

  async getInstallation() {
    return {
      installationId: "4242",
      accountLogin: "acme",
      accountType: "Organization" as const,
      repositorySelection: "selected" as const,
      suspended: false,
    };
  }
  async getRepository(_c: ProviderConnection, repo: RepoRef) {
    return {
      externalId: "9001",
      owner: repo.owner,
      name: repo.name,
      fullName: `${repo.owner}/${repo.name}`,
      url: `https://github.com/${repo.owner}/${repo.name}`,
      defaultBranch: "main",
      visibility: "private" as const,
      primaryLanguage: "TypeScript",
      archived: false,
      description: null,
      updatedAt: null,
    };
  }
  async detectLanguages() {
    return { TypeScript: 1200 };
  }
  async readFile(_c: ProviderConnection, _r: RepoRef, path: string) {
    const content = FILES[path];
    return content === undefined
      ? null
      : { path, sha: "f".repeat(40), size: content.length, content, truncated: false };
  }
  async createBranch(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { name: string; fromBranch: string },
  ) {
    if (this.branches.has(input.name))
      throw new ProviderValidationError("Reference already exists");
    const base = this.branches.get(input.fromBranch)!;
    this.branches.set(input.name, base);
    return { name: input.name, commitSha: base, protected: false };
  }
  async commitChanges(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { branch: string; message: string; changes: FileChange[] },
  ) {
    this.commits.push(input.changes);
    const sha = `c0mm17${this.commits.length}`.replace(/[^0-9a-f]/g, "0").padEnd(40, "0");
    this.branches.set(input.branch, sha);
    return { commitSha: sha };
  }
  async createPullRequest(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { title: string; head: string; base: string; draft?: boolean },
  ) {
    const number = 100 + this.pulls.length + 1;
    const pr = {
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      state: "open" as const,
      draft: !!input.draft,
      title: input.title,
      headBranch: input.head,
      baseBranch: input.base,
      mergeable: null,
      updatedAt: null,
    };
    this.pulls.push(pr);
    return pr;
  }
  merges: number[] = [];
  async getPullRequest(_c: ProviderConnection, _r: RepoRef, number: number) {
    const pr = this.pulls.find((p) => p.number === number);
    if (!pr) throw new ProviderError("Not found", 404);
    return { ...pr, headSha: this.branches.get(pr.headBranch) ?? null, mergeable: pr.state === "open" ? true : null, mergeableState: pr.state === "open" ? "clean" : null };
  }
  async mergePullRequest(_c: ProviderConnection, _r: RepoRef, number: number, input: { sha: string }) {
    const pr = this.pulls.find((p) => p.number === number);
    if (!pr || this.branches.get(pr.headBranch) !== input.sha) return { merged: false, sha: null, message: "Head branch was modified" };
    this.merges.push(number);
    const sha = "e".repeat(40);
    Object.assign(pr, { state: "merged", mergeCommitSha: sha });
    return { merged: true, sha, message: null };
  }
  async listRepositories(): Promise<never> {
    throw new Error("not used");
  }
  async listBranches(): Promise<never> {
    throw new Error("not used");
  }
  async listFiles(): Promise<never> {
    throw new Error("not used");
  }
}

// ------------------------------------------------------------------ wiring

let app: App;
let readerApp: App;
let db: Firestore;
/** A second client: reads what a fresh request (or a page reload) would see. */
let reader: Firestore;
let store: DataStore;
let github: FakeGitHub;
let orgService: OrganizationService;
let services: ReturnType<typeof createDomainServices>;
let integrations: IntegrationService;
let queue: InMemoryScanQueue;
let runner: ScanRunner;
let brokenRepositoryId: string | null = null;

const now = () => new Date();
const drain = () => queue.drain((job) => runner.runStep(job), 500);

const read = async (path: string): Promise<DocumentData | undefined> =>
  (await reader.doc(path).get()).data();
const list = async (path: string): Promise<(DocumentData & { id: string })[]> =>
  (await reader.collection(path).get()).docs.map((d) => ({ ...d.data(), id: d.id }));
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

beforeAll(() => {
  // Never touch a real project: the emulators must be running and the project id must be a demo id.
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    throw new Error(
      "Firestore and Storage emulators are required; run via `npm run test:emulator`.",
    );
  }
  app = initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKET }, `persistence-${RUN}`);
  readerApp = initializeApp({ projectId: PROJECT_ID }, `persistence-reader-${RUN}`);
  db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  reader = getFirestore(readerApp);
  store = createAdminDataStore(db);
  const files = createAdminFileStore(() => getStorage(app).bucket(BUCKET));
  github = new FakeGitHub();
  queue = new InMemoryScanQueue();

  const sources: ScanSourceFactory = {
    async open(_org, repository) {
      if (repository.id === brokenRepositoryId)
        throw new ProviderError("GitHub is unavailable", 503);
      if (repository.data.name === "inventory") return new InMemoryRepositorySource(INVENTORY_FILES);
      return new InMemoryRepositorySource(FILES, "e".repeat(40));
    },
  };
  const gateway: GitProviderGateway = {
    forRepository: async (_org, repository) => ({
      provider: github,
      connection: { provider: "github", installationId: "4242" },
      repo: { owner: repository.data.owner, name: repository.data.name },
    }),
  };
  services = createDomainServices(
    store,
    files,
    now,
    queue,
    sources,
    gateway,
    "https://flags.example.com",
  );
  orgService = new OrganizationService(createAdminOrgStore(db));
  integrations = new IntegrationService(store, services.repos, services.repositories, () => github);
  const worker = new ScanWorker({
    store,
    repos: services.repos,
    flags: services.flags,
    findings: services.findings,
    ports: defaultPipelinePorts(store, services.repos, sources, now),
    logger: new MemoryLogger(),
    now,
  });
  runner = new ScanRunner(worker, queue);
});

afterAll(async () => {
  await Promise.all([deleteApp(app), deleteApp(readerApp)]);
});

// ------------------------------------------------------------------- tests

let orgId: string;
let otherOrgId: string;
let repositoryId: string;
let scanId: string;

describe("users and organizations (Firestore emulator)", () => {
  it("creates users/{uid} with server timestamps and is idempotent", async () => {
    for (const a of [admin, maintainer, reviewer, viewer, outsider]) {
      expect(
        await syncUserProfile(store, {
          uid: a.uid,
          email: a.email,
          displayName: a.displayName,
          photoURL: null,
        }),
      ).toBe("created");
    }
    expect(
      await syncUserProfile(store, {
        uid: admin.uid,
        email: admin.email,
        displayName: admin.displayName,
        photoURL: null,
      }),
    ).toBe("unchanged");
    const profile = await read(`users/${admin.uid}`);
    expect(profile).toMatchObject({ uid: admin.uid, email: admin.email, displayName: "ada" });
    expect(profile!.createdAt).toBeInstanceOf(Timestamp);
    expect(profile!.updatedAt).toBeInstanceOf(Timestamp);
  });

  it("creates an organization with its admin membership and an audit entry", async () => {
    ({ orgId } = await orgService.createOrganization(admin, { name: `Acme ${RUN}` }));
    ({ orgId: otherOrgId } = await orgService.createOrganization(outsider, {
      name: `Evil ${RUN}`,
    }));

    const org = await read(`organizations/${orgId}`);
    expect(org).toMatchObject({ name: `Acme ${RUN}`, createdBy: admin.uid });
    expect(org!.createdAt).toBeInstanceOf(Timestamp);
    expect(await read(`organizations/${orgId}/members/${admin.uid}`)).toMatchObject({
      organizationId: orgId,
      uid: admin.uid,
      role: "admin",
    });
    const audit = await list(`organizations/${orgId}/auditLogs`);
    expect(audit.map((a) => a.action)).toContain("organization.created");
  });

  it("adds invited members with the invited role, and blocks self-promotion", async () => {
    for (const [member, role] of [
      [maintainer, "maintainer"],
      [reviewer, "maintainer"],
      [viewer, "viewer"],
    ] as const) {
      const { code } = await orgService.createInvitation(admin, {
        orgId,
        email: member.email,
        role,
      });
      await orgService.acceptInvitation(member, { code: formatInviteCode(code) });
      expect(await read(`organizations/${orgId}/members/${member.uid}`)).toMatchObject({
        role,
        organizationId: orgId,
      });
    }
    await expectCode(
      orgService.changeRole(viewer, { orgId, uid: viewer.uid, role: "admin" }),
      "permission-denied",
    );
    await expectCode(
      orgService.changeRole(maintainer, { orgId, uid: maintainer.uid, role: "admin" }),
      "permission-denied",
    );
    await expectCode(
      orgService.changeRole(outsider, { orgId, uid: outsider.uid, role: "admin" }),
      "permission-denied",
    );
    expect((await read(`organizations/${orgId}/members/${viewer.uid}`))!.role).toBe("viewer");
    expect(await read(`organizations/${orgId}/members/${outsider.uid}`)).toBeUndefined();
  });
});

describe("GitHub connection and repository import", () => {
  it("stores only non-secret integration metadata", async () => {
    await expectCode(
      integrations.completeGitHubInstallation(maintainer, orgId, "4242"),
      "permission-denied",
    );
    await integrations.completeGitHubInstallation(admin, orgId, "4242");
    const integration = await read(`organizations/${orgId}/integrations/github`);
    expect(integration).toMatchObject({
      organizationId: orgId,
      installationId: "4242",
      accountLogin: "acme",
      status: "active",
    });
    expect(JSON.stringify(integration)).not.toMatch(/token|secret|private|password/i);
    expect(integration!.createdAt).toBeInstanceOf(Timestamp);
    expect(await read("githubInstallations/4242")).toMatchObject({ organizationId: orgId });
    // The same installation can't be linked to a second organization.
    await expectCode(
      integrations.completeGitHubInstallation(outsider, otherOrgId, "4242"),
      "conflict",
    );
  });

  it("imports a repository once, even when requested twice", async () => {
    await expectCode(
      integrations.connectRepository(viewer, orgId, { owner: "acme", name: "web" }),
      "permission-denied",
    );
    ({ repositoryId } = await integrations.connectRepository(admin, orgId, {
      owner: "acme",
      name: "web",
    }));
    expect(repositoryId).toBe(repositoryIdFor("github", "acme", "web"));
    await integrations
      .connectRepository(admin, orgId, { owner: "acme", name: "web" })
      .catch(() => undefined);

    const repos = await list(`organizations/${orgId}/repositories`);
    expect(repos.filter((r) => r.fullName === "acme/web")).toHaveLength(1);
    const repo = repos.find((r) => r.id === repositoryId)!;
    expect(repo).toMatchObject({
      organizationId: orgId,
      provider: "github",
      owner: "acme",
      name: "web",
      defaultBranch: "main",
      status: "active",
      externalId: "9001",
    });
    expect(repo.createdAt).toBeInstanceOf(Timestamp);
    expect(repo).toMatchObject({ createdBy: admin.uid, connectedBy: admin.uid });
    expect(repo.connectedAt).toBeInstanceOf(Timestamp);
    expect(JSON.stringify(repo)).not.toMatch(/token|secret|private_?key/i);
  });
});

describe("usage imports (Storage + Firestore emulators)", () => {
  it("validates, stores and aggregates an uploaded CSV", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => {
      const at = new Date(Date.now() - (i + 1) * DAY_MS).toISOString();
      return ["", "acme/web", "new_checkout", at, "production", "", "true", "500", "sdk", ""].join(
        ",",
      );
    });
    const csv = [
      USAGE_COLUMNS.join(","),
      ...rows,
      ["", "acme/web", "new_checkout", "not-a-date", "production", "", "true", "1", "sdk", ""].join(
        ",",
      ),
    ].join("\n");
    const bytes = new TextEncoder().encode(csv);

    await expectCode(
      services.usageImports.importFile(viewer, orgId, { fileName: "usage.csv", contentType: "text/csv", bytes }),
      "permission-denied",
    );
    // Processed in memory: nothing is written to Cloud Storage.
    const created = await services.usageImports.importFile(maintainer, orgId, { fileName: "../../evil.csv", contentType: "text/csv", bytes });
    const record = await read(`organizations/${orgId}/usageImports/${created.importId}`);
    expect(record).toMatchObject({ organizationId: orgId, status: "completed", storagePath: null, fileName: "evil.csv" });
    expect(record!.updatedAt).toBeInstanceOf(Timestamp);
    expect(JSON.stringify(record)).toContain("timestamp"); // the bad row is reported with its column
    const aggregates = await store.query(usageAggregatesCollection(orgId, created.importId));
    expect(aggregates.length).toBeGreaterThan(0);
  });
});

describe("scans and findings", () => {
  it("persists the scan lifecycle, flags and findings with source locations", async () => {
    await expectCode(services.scans.start(viewer, orgId, { repositoryId }), "permission-denied");
    const started = await services.scans.start(maintainer, orgId, {
      repositoryId,
      idempotencyKey: `scan-${RUN}`,
    });
    scanId = started.scanId;
    expect(started.created).toBe(true);
    // A repeated submission maps to the same scan; a second concurrent scan is refused.
    expect(
      await services.scans.start(maintainer, orgId, {
        repositoryId,
        idempotencyKey: `scan-${RUN}`,
      }),
    ).toEqual({ scanId, created: false });
    await expectCode(services.scans.start(maintainer, orgId, { repositoryId }), "conflict");
    expect(await read(`organizations/${orgId}/scans/${scanId}`)).toMatchObject({
      status: "pending",
      currentStage: "queued",
    });

    await drain();
    const scan = await read(`organizations/${orgId}/scans/${scanId}`);
    expect(scan).toMatchObject({
      organizationId: orgId,
      repositoryId,
      branch: "main",
      status: "completed",
      currentStage: "completed",
      progress: 100,
      filesScanned: 2,
      requestedBy: maintainer.uid,
      repositoryFullName: "acme/web",
    });
    expect(scan!.completedAt).toBeInstanceOf(Timestamp);
    expect(scan!.flagsDetected).toBeGreaterThanOrEqual(2);

    const flags = await list(`organizations/${orgId}/flags`);
    expect(flags.map((f) => f.key).sort()).toEqual(["beta_api", "new_checkout"]);

    const findings = await list(`organizations/${orgId}/findings`);
    const checkout = findings.find((f) => f.flagKey === "new_checkout");
    expect(checkout).toBeDefined();
    expect(checkout).toMatchObject({ organizationId: orgId, repositoryId, scanId, branch: "main" });
    expect(checkout!.sourceReferences).toEqual([
      expect.objectContaining({ filePath: "src/checkout.ts", line: 5 }),
    ]);
    expect(checkout!.createdAt).toBeInstanceOf(Timestamp);
  });

  it("never persists secrets from code snippets (Firestore or Storage)", async () => {
    const docs = [
      ...(await list(`organizations/${orgId}/flags`)),
      ...(await list(`organizations/${orgId}/findings`)),
      ...(await list(`organizations/${orgId}/scans`)),
      ...(await list(`organizations/${orgId}/scans/${scanId}/flagStates`)),
      ...(await list(`organizations/${orgId}/auditLogs`)),
    ];
    expect(docs.length).toBeGreaterThan(0);
    // The beta_api line was detected and stored, with the key masked.
    expect(JSON.stringify(docs)).toContain('apiKey: \\"[REDACTED]\\"');
    expect(JSON.stringify(docs)).not.toContain(SECRET);
    const [objects] = await getStorage(app)
      .bucket(BUCKET)
      .getFiles({ prefix: `organizations/${orgId}/` });
    for (const object of objects) {
      const [content] = await object.download();
      expect(content.toString("utf8"), object.name).not.toContain(SECRET);
    }
  });

  it("rescanning updates findings in place (stable fingerprints, no duplicates)", async () => {
    const before = await list(`organizations/${orgId}/findings`);
    const { scanId: second } = await services.scans.start(maintainer, orgId, { repositoryId });
    await drain();
    expect((await read(`organizations/${orgId}/scans/${second}`))!.status).toBe("completed");
    const after = await list(`organizations/${orgId}/findings`);
    expect(after.map((f) => f.id).sort()).toEqual(before.map((f) => f.id).sort());
    expect(after.find((f) => f.flagKey === "new_checkout")!.scanId).toBe(second);
    scanId = second;
  });

  it("records cancelled and failed scans with their final status", async () => {
    const { scanId: cancelled } = await services.scans.start(maintainer, orgId, { repositoryId });
    expect(await services.scans.cancel(maintainer, orgId, cancelled)).toEqual({
      state: "cancelled",
    });
    await drain();
    expect(await read(`organizations/${orgId}/scans/${cancelled}`)).toMatchObject({
      status: "cancelled",
    });

    brokenRepositoryId = repositoryId;
    try {
      const { scanId: failed } = await services.scans.start(maintainer, orgId, { repositoryId });
      await drain();
      const scan = await read(`organizations/${orgId}/scans/${failed}`);
      expect(scan!.status).toBe("failed");
      expect(scan!.errors.length).toBeGreaterThan(0);
      expect(scan!.completedAt).toBeInstanceOf(Timestamp);
    } finally {
      brokenRepositoryId = null;
    }
    // The failures didn't touch the findings of the last good scan.
    expect(
      (await list(`organizations/${orgId}/findings`)).find((f) => f.flagKey === "new_checkout")!
        .scanId,
    ).toBe(scanId);
  });

  it("keeps other organizations out of the data", async () => {
    const checkout = (await list(`organizations/${orgId}/findings`)).find(
      (f) => f.flagKey === "new_checkout",
    )!;
    await expectCode(
      services.findings.act(outsider, orgId, checkout.id, { action: "approve_cleanup" }),
      "permission-denied",
    );
    await expectCode(services.scans.start(outsider, orgId, { repositoryId }), "permission-denied");
    // Ids are organization-scoped: the same id in another organization doesn't exist.
    await expectCode(
      services.findings.act(outsider, otherOrgId, checkout.id, { action: "approve_cleanup" }),
      "not-found",
    );
  });
});

describe("cleanup patches and pull request records", () => {
  let findingId: string;
  let patchId: string;

  it("stores the patch with its finding, scan and repository, and the artifact in Storage", async () => {
    findingId = (await list(`organizations/${orgId}/findings`)).find(
      (f) => f.flagKey === "new_checkout",
    )!.id;
    await expectCode(
      services.findings.act(viewer, orgId, findingId, { action: "approve_cleanup" }),
      "permission-denied",
    );
    await services.findings.act(maintainer, orgId, findingId, { action: "approve_cleanup" });
    // Concurrent requests (a double click) serialise in Firestore: exactly one patch stays active.
    const results = await Promise.all([1, 2, 3].map(() => services.patches.generate(maintainer, orgId, { findingId })));
    const all = (await list(`organizations/${orgId}/patches`)).filter((p) => p.findingId === findingId);
    expect(all).toHaveLength(3);
    const active = all.filter((p) => p.status !== "superseded");
    expect(active).toHaveLength(1);
    expect(results.map((r) => r.patchId)).toContain(active[0]!.id);
    const generated = results.find((r) => r.patchId === active[0]!.id)!;
    expect(generated.status).toBe("ready");
    patchId = generated.patchId;

    const patch = await read(`organizations/${orgId}/patches/${patchId}`);
    expect(patch).toMatchObject({
      organizationId: orgId,
      findingId,
      findingScanId: scanId,
      repositoryId,
      flagKey: "new_checkout",
      branch: "main",
      status: "ready",
    });
    expect(patch!.diff).toContain('-  if (isEnabled("new_checkout")) {');
    expect(patch!.createdAt).toBeInstanceOf(Timestamp);
    expect(patch!.updatedAt).toBeInstanceOf(Timestamp);
    // Only the change set's fingerprint is persisted (no Storage object); it is rebuilt from the commit.
    expect(patch!.artifact).toMatchObject({ path: "", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const [objects] = await getStorage(app).bucket(BUCKET).getFiles({ prefix: `organizations/${orgId}/patches/` });
    expect(objects).toEqual([]);
  });

  it("stores PR metadata after explicit approval, and never opens a second PR", async () => {
    await expectCode(
      services.patches.approve(viewer, orgId, patchId, { reviewedDiff: true }),
      "permission-denied",
    );
    await services.patches.approve(reviewer, orgId, patchId, { reviewedDiff: true });
    const approval = { patchId, approve: true, confirmFlagKey: "new_checkout" };
    await expectCode(services.pullRequests.create(viewer, orgId, approval), "permission-denied");
    await expectCode(
      services.pullRequests.create(maintainer, orgId, { patchId }),
      "invalid-argument",
    );
    expect(github.pulls).toHaveLength(0);

    const result = await services.pullRequests.create(maintainer, orgId, approval);
    expect(result).toMatchObject({
      status: "open",
      created: true,
      externalUrl: "https://github.com/acme/web/pull/101",
    });
    const again = await services.pullRequests.create(maintainer, orgId, approval);
    expect(again).toMatchObject({ status: "open", created: false });
    expect(github.pulls).toHaveLength(1);

    const prId = pullRequestIdForPatch(patchId);
    const prs = await list(`organizations/${orgId}/pullRequests`);
    expect(prs).toHaveLength(1);
    const pr = prs[0]!;
    expect(pr).toMatchObject({
      id: prId,
      organizationId: orgId,
      patchId,
      findingId,
      repositoryId,
      repositoryFullName: "acme/web",
      flagKey: "new_checkout",
      baseBranch: "main",
      headBranch: github.pulls[0]!.headBranch,
      baseCommitSha: "a1b2c3d4".padEnd(40, "0"),
      headCommitSha: github.branches.get(github.pulls[0]!.headBranch),
      externalNumber: 101,
      externalUrl: "https://github.com/acme/web/pull/101",
      status: "open",
      requestedBy: maintainer.uid,
      approvedBy: maintainer.uid,
      filesChanged: ["src/checkout.ts"],
    });
    for (const field of ["createdAt", "updatedAt", "approvedAt", "lastSyncedAt"])
      expect(pr[field], field).toBeInstanceOf(Timestamp);
    expect(pr.description).toContain(`https://flags.example.com/findings/${findingId}`);
    expect(JSON.stringify(pr)).not.toMatch(/ghs_|ghp_|token|private_?key/i);
  });

  it("records a merge only after the provider confirms it, and resolves the finding", async () => {
    const prId = pullRequestIdForPatch(patchId);
    const approval = { approve: true, confirmFlagKey: "new_checkout" };
    await expectCode(services.pullRequests.accept(viewer, orgId, prId, approval), "permission-denied");
    expect(github.merges).toEqual([]);

    const merged = await services.pullRequests.accept(reviewer, orgId, prId, approval);
    expect(merged).toMatchObject({ status: "merged", merged: true, alreadyMerged: false, mergeCommitSha: "e".repeat(40) });
    expect(github.merges).toEqual([101]);
    const pr = await read(`organizations/${orgId}/pullRequests/${prId}`);
    expect(pr).toMatchObject({ status: "merged", decision: "accepted", decidedBy: reviewer.uid, mergeCommitSha: "e".repeat(40), mergeError: null });
    expect(pr!.decidedAt).toBeInstanceOf(Timestamp);
    expect((await read(`organizations/${orgId}/findings/${findingId}`))!.status).toBe("resolved");
  });

  it("audits every important step", async () => {
    const actions = (await list(`organizations/${orgId}/auditLogs`)).map((a) => a.action as string);
    for (const action of [
      "organization.created",
      "member.added",
      "integration.connected",
      "repository.connected",
      "scan.requested",
      "scan.completed",
      "scan.cancelled",
      "scan.failed",
      "cleanup.approved",
      "patch.generated",
      "patch.approved",
      "pull_request.approved",
      "pull_request.opened",
    ]) {
      expect(actions, action).toContain(action);
    }
    const entries = await list(`organizations/${orgId}/auditLogs`);
    expect(
      entries.every((e) => e.organizationId === orgId && e.timestamp instanceof Timestamp),
    ).toBe(true);
  });
});

describe("pages read persisted data", () => {
  it("builds the dashboard and findings list from Firestore", async () => {
    const dashboard = await loadDashboard(services, orgId, {}, new Date());
    expect(dashboard.metrics.totalFlags).toBe(2);
    expect(dashboard.flagRows.map((f) => f.name).sort()).toEqual(["beta_api", "new_checkout"]);
    expect(dashboard.latestScan).toMatchObject({ repositoryId, repositoryFullName: "acme/web" });
    expect(dashboard.recentPullRequests).toEqual([
      expect.objectContaining({
        repositoryFullName: "acme/web",
        // Merged by the earlier accept test (recorded after the provider confirmed it).
        status: "merged",
        externalUrl: "https://github.com/acme/web/pull/101",
      }),
    ]);

    const { rows } = await loadFindingRows(
      services,
      orgId,
      await loadRepositoryNames(services, orgId),
    );
    const persisted = await list(`organizations/${orgId}/findings`);
    expect(rows.map((r) => r.id).sort()).toEqual(persisted.map((f) => f.id).sort());
    expect(rows.every((r) => r.repositoryName === "acme/web")).toBe(true);
  });
});

describe("migration: redact snippets stored before redaction existed", () => {
  it("dry-runs, applies once, and is a no-op when re-run", async () => {
    // Simulate legacy data: a finding and a scan flag-state written with a raw secret.
    const legacy = `if (isEnabled("new_checkout")) { const token = "${SECRET}"; }`;
    const finding = (await list(`organizations/${orgId}/findings`)).find((f) => f.flagKey === "new_checkout")!;
    const statePath = `organizations/${orgId}/scans/${scanId}/flagStates`;
    const state = (await list(statePath)).find((s) => s.flagKey === "new_checkout")!;
    await db.doc(`organizations/${orgId}/findings/${finding.id}`).update({
      sourceReferences: [{ ...finding.sourceReferences[0], snippet: legacy }],
    });
    await db.doc(`${statePath}/${state.id}`).update({
      references: [{ ...state.references[0], codeSnippet: legacy }],
    });
    const updatedAtBefore = (await read(`organizations/${orgId}/findings/${finding.id}`))!.updatedAt;
    const auditCount = async () =>
      (await list(`organizations/${orgId}/auditLogs`)).filter((a) => a.action === "maintenance.snippets_redacted").length;

    const dry = await redactStoredSnippets(store, orgId, { apply: false });
    expect(dry).toMatchObject({ applied: false, findingsChanged: 1, flagStatesChanged: 1 });
    expect(JSON.stringify(await read(`organizations/${orgId}/findings/${finding.id}`))).toContain(SECRET);
    expect(await auditCount()).toBe(0);

    const applied = await redactStoredSnippets(store, orgId, { apply: true });
    expect(applied).toMatchObject({ applied: true, findingsChanged: 1, flagStatesChanged: 1 });
    const after = await read(`organizations/${orgId}/findings/${finding.id}`);
    expect(after!.sourceReferences[0].snippet).toBe('if (isEnabled("new_checkout")) { const token = "[REDACTED]"; }');
    expect(after!.updatedAt).toEqual(updatedAtBefore);
    expect(JSON.stringify(await list(statePath))).not.toContain(SECRET);
    expect(await auditCount()).toBe(1);

    const rerun = await redactStoredSnippets(store, orgId, { apply: true });
    expect(rerun).toMatchObject({ findingsChanged: 0, flagStatesChanged: 0 });
    expect(rerun.findingsScanned).toBeGreaterThan(0);
    expect(await auditCount()).toBe(1);
  });
});

describe("flag inventory on real Firestore (declarations, references, relations, SDKs)", () => {
  it("persists config declarations apart from references, relations, and the scan's SDKs", async () => {
    for (const f of await new LocalDirectorySource(INVENTORY_DIR).listFiles()) {
      INVENTORY_FILES[f.path] = readFileSync(`${INVENTORY_DIR}/${f.path}`, "utf8");
    }
    const { repositoryId: inventoryId } = await integrations.connectRepository(admin, orgId, { owner: "acme", name: "inventory" });
    const { scanId: inventoryScan } = await services.scans.start(maintainer, orgId, { repositoryId: inventoryId });
    await drain();

    const scan = await read(`organizations/${orgId}/scans/${inventoryScan}`);
    expect(scan).toMatchObject({ status: "completed", flagsDetected: 6 });
    expect(scan!.sdkDependencies).toEqual([{ provider: "launchdarkly", packageName: "@launchdarkly/node-server-sdk", version: "^9.4.0", manifest: "package.json" }]);
    expect(scan!.warnings.map((w: { code: string }) => w.code)).toContain("MALFORMED_CONFIG");

    const states = await list(`organizations/${orgId}/scans/${inventoryScan}/flagStates`);
    const byKey = Object.fromEntries(states.map((s) => [s.flagKey, s]));
    expect(byKey.new_checkout!.references).toHaveLength(4);
    expect(byKey.new_checkout!.declarations).toEqual([expect.objectContaining({ sourceFile: "config/flags.json", lineNumber: 4, format: "json", defaultValue: true })]);
    expect(byKey.new_checkout!.related).toEqual([{ relatedKey: "express_pay", kind: "same_condition", sourceFile: "src/checkout.ts", lineNumber: 4 }]);
    // Config-only: no references field is written (empty arrays aren't stored); the schema reads it as [].
    expect(byKey.legacy_banner).toMatchObject({ declarations: [expect.objectContaining({ defaultValue: false })] });
    expect(byKey.legacy_banner!.references).toBeUndefined();
    const parsed = await store.get(flagStateDoc(orgId, inventoryScan, byKey.legacy_banner!.flagId));
    expect(parsed!.data.references).toEqual([]);
    expect(JSON.stringify(states)).not.toContain("sk-test-FAKE");
    expect(await read(`organizations/${orgId}/flags/${states.find((s) => s.flagKey === "holiday_promo")!.flagId}`)).toMatchObject({ key: "holiday_promo", referenceCount: 0 });
  });
});
