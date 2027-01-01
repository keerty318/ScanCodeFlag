import { createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import {
  getFirestore,
  Timestamp,
  type DocumentData,
  type Firestore,
} from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AiAnalysisService, CODE_SYSTEM_PROMPT, SCAN_SUMMARY_SYSTEM_PROMPT } from "@/domain/ai/service";
import type { DataStore } from "@/domain/data/store";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { OrganizationService } from "@/domain/organizations/organization-service";
import { formatInviteCode } from "@/domain/organizations/invite-code";
import type { Actor } from "@/domain/organizations/types";
import { coverageBuckets } from "@/domain/scans/coverage";
import { defaultPipelinePorts, settingsCodeExplainer } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { pullRequestIdForPatch } from "@/domain/services/pull-request-service";
import { createAdminDataStore as realAdminDataStore } from "@/lib/firebase/server/admin-data-store";
import { createAdminFileStore } from "@/lib/firebase/server/admin-file-store";
import { createAdminOrgStore } from "@/lib/firebase/server/org-store";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { FakeAiProvider, validReply } from "../support/fake-ai-provider";
import { INITIAL_SHA, simulatedGitHub } from "../support/simulated-github";

/**
 * A complete scan → review → cleanup → pull request → merge cycle persisted in
 * the Firestore and Storage EMULATORS by the production services, stores, scan
 * worker and GitHub provider. Only GitHub's HTTP API is simulated
 * (tests/support/simulated-github.ts) and the AI provider is a scripted fake.
 *
 * Every assertion reads the saved records back through a separate Admin app,
 * and again through a brand-new app and new services (as a page refresh does).
 * Run with `npm run test:emulator` (isolated ports, firebase.test.json).
 */

const PROJECT_ID = "demo-feature-flags";
const BUCKET = `${PROJECT_ID}.appspot.com`;
const RUN = Date.now().toString(36);
const ENV_SECRET = "sk-env-value-must-never-be-stored";
const MODULES = 700; // more files than one Firestore batch (500 writes) can hold

const actor = (name: string): Actor => ({
  uid: `${name}-${RUN}`,
  email: `${name}-${RUN}@acme.dev`,
  displayName: name,
});
const admin = actor("ada");
const maintainer = actor("max");
const viewer = actor("vic");
const outsider = actor("oscar");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: DataStore;

// The production scan source and PR gateway resolve the provider and the store through these modules.
vi.mock("@/lib/integrations/registry", () => ({
  getRepositoryProvider: () => provider,
  isProviderConfigured: () => true,
}));
// With a Firestore instance it is the real store; without one (production default) it is this test's emulator store.
vi.mock("@/lib/firebase/server/admin-data-store", async (original) => {
  const real = await original<typeof import("@/lib/firebase/server/admin-data-store")>();
  return {
    ...real,
    createAdminDataStore: (db?: Firestore) => (db ? real.createAdminDataStore(db) : store),
  };
});
const { githubSources } = await import("@/lib/scans");
const { githubGateway } = await import("@/lib/integrations/git-gateway");

function fixtureFiles(name: string): Record<string, string> {
  const root = join(__dirname, "..", "fixtures", "sample-repos", name);
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(root, full).split("\\").join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  delete out["expected.json"];
  return out;
}

function repositoryFiles(): Record<string, string> {
  const files: Record<string, string> = {
    ...fixtureFiles("unused-code-static"),
    "src/checkout.ts":
      'declare function isFeatureEnabled(key: string): boolean;\nexport const checkout = () => (isFeatureEnabled("new_checkout") ? "v2" : "v1");\n',
    "src/broken.ts": "export function (\n", // can't be parsed: a partial failure
    ".env": `API_KEY=${ENV_SECRET}\n`, // never read
    "scripts/deploy.rb": "puts 'deploy'\n",
    "public/logo.png": "PNG",
  };
  // Many nested modules, all used (re-exported by an index), so the scan writes more than one batch.
  const exports: string[] = [];
  for (let i = 0; i < MODULES; i++) {
    files[`src/modules/m${i % 7}/f${i}.ts`] = `export const value${i} = ${i};\n`;
    exports.push(`export * from "./m${i % 7}/f${i}";`);
  }
  files["src/modules/index.ts"] = `${exports.join("\n")}\n`;
  // index.ts at src/ already imports the rest of the fixture; make the modules index reachable from it too.
  files["src/index.ts"] =
    `${files["src/index.ts"]}import * as modules from "./modules";\nconsole.log(Object.keys(modules).length);\n`;
  return files;
}

let app: App;
let readerApp: App;
let reader: Firestore;
let services: ReturnType<typeof createDomainServices>;
let orgId: string;
let otherOrgId: string;
let repositoryId: string;
let scanId: string;
let repoFiles: Record<string, string>;

const readDoc = async (path: string) => (await reader.doc(path).get()).data();
const listDocs = async (path: string): Promise<(DocumentData & { id: string })[]> =>
  (await reader.collection(path).get()).docs.map((d) => ({ ...d.data(), id: d.id }));
const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    throw new Error(
      "Firestore and Storage emulators are required; run via `npm run test:emulator`.",
    );
  }
  app = initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKET }, `pipeline-${RUN}`);
  readerApp = initializeApp({ projectId: PROJECT_ID }, `pipeline-reader-${RUN}`);
  const db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  reader = getFirestore(readerApp);
  store = realAdminDataStore(db);
  const files = createAdminFileStore(() => getStorage(app).bucket(BUCKET));

  sim = simulatedGitHub();
  repoFiles = repositoryFiles();
  sim.world.repos.get("ada-gh/shop")!.files = { ...repoFiles };
  const fetchImpl = sim.fetchImpl;
  provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth: new GitHubAppAuth({
      appId: "1234",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl,
    }),
    fetchImpl,
    sleep: async () => undefined,
  });

  const ai = new AiAnalysisService({
    provider: new FakeAiProvider([
      (req) =>
        req.system === CODE_SYSTEM_PROMPT
          ? CODE_REPLY
          : req.system === SCAN_SUMMARY_SYSTEM_PROMPT
            ? JSON.stringify({
                overview: "Unused helpers were found; coverage was partial.",
                // c1 exists in the input; c999 does not and must be dropped.
                keyPoints: [{ text: "The strongest finding.", refs: ["c1", "c999"] }],
                riskSummary: "r",
                cleanupSummary: "c",
                uncertainty: "One file couldn't be parsed.",
                nextSteps: [],
              })
            : validReply(),
    ]),
    config: { maxAttempts: 1 },
    sleep: async () => undefined,
  });
  const queue = new InMemoryScanQueue();
  const now = () => new Date();
  services = createDomainServices(
    store,
    files,
    now,
    queue,
    githubSources,
    githubGateway(store),
    "https://flags.example.com",
    settingsCodeExplainer(store, ai),
  );
  const runner = new ScanRunner(
    new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: defaultPipelinePorts(store, services.repos, githubSources, now, ai, files),
      logger: new MemoryLogger(),
      now,
    }),
    queue,
  );

  // Organization and members, through the production organization service.
  const orgs = new OrganizationService(createAdminOrgStore(db));
  ({ orgId } = await orgs.createOrganization(admin, { name: `Pipeline ${RUN}` }));
  ({ orgId: otherOrgId } = await orgs.createOrganization(outsider, { name: `Other ${RUN}` }));
  for (const [member, role] of [
    [maintainer, "maintainer"],
    [viewer, "viewer"],
  ] as const) {
    const { code } = await orgs.createInvitation(admin, { orgId, email: member.email, role });
    await orgs.acceptInvitation(member, { code: formatInviteCode(code) });
  }
  await services.settings.update(admin, orgId, "ai", { enabled: true, redactCode: false }, { acknowledgeCodeSharing: true });

  // GitHub App connection and repository import (the user authorizes on GitHub; the code is verified).
  const integrations = new IntegrationService(
    store,
    services.repos,
    services.repositories,
    () => provider,
  );
  const githubUser = await verifyInstallationAccess(
    {
      webUrl: "https://github.com",
      apiUrl: "https://api.github.com",
      clientId: "Iv1.app",
      clientSecret: "app-client-secret-not-stored",
      fetchImpl,
    },
    "code-ada",
    "111",
  );
  await integrations.completeGitHubInstallation(admin, orgId, "111", githubUser);
  ({ repositoryId } = await integrations.connectRepository(admin, orgId, {
    owner: "ada-gh",
    name: "shop",
  }));

  sim.world.writes.length = 0;
  ({ scanId } = await services.scans.start(maintainer, orgId, { repositoryId }));
  await queue.drain((job) => runner.runStep(job), 2000);
}, 300_000);

afterAll(async () => {
  await Promise.all([deleteApp(app), deleteApp(readerApp)]);
});

const CODE_REPLY = JSON.stringify({
  summary: "A helper nothing in the repository calls.",
  whatItDoes: "Formats a value.",
  whySuspected: "No reference was found.",
  checked: ["References in its module"],
  risks: ["Code loading it by name would break."],
  additionalChecks: ["Search other repositories."],
  recommendation: "investigate",
});

const scanPath = () => `organizations/${orgId}/scans/${scanId}`;
const codeFindings = () => listDocs(`organizations/${orgId}/codeFindings`);
const findingFor = async (kind: string, file: string, symbol: string | null = null) =>
  (await codeFindings()).find(
    (f) => f.kind === kind && f.filePath === file && (f.symbol ?? null) === symbol,
  )!;

describe("scan metadata, coverage and partial failures (read back from the emulator)", () => {
  it("stores repository identity, branch, commit, timestamps, final stage and progress", async () => {
    const scan = (await readDoc(scanPath()))!;
    expect(scan).toMatchObject({
      organizationId: orgId,
      repositoryId,
      repositoryFullName: "ada-gh/shop",
      branch: "main",
      commitSha: INITIAL_SHA,
      requestedBy: maintainer.uid,
      status: "partially_completed",
      currentStage: "partially_completed",
      progress: 100,
    });
    for (const field of ["createdAt", "updatedAt", "startedAt", "completedAt"])
      expect(scan[field], field).toBeInstanceOf(Timestamp);
    expect((scan.completedAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(
      (scan.startedAt as Timestamp).toMillis(),
    );
    const repository = (await readDoc(`organizations/${orgId}/repositories/${repositoryId}`))!;
    expect(repository).toMatchObject({
      fullName: "ada-gh/shop",
      externalId: "9001",
      provider: "github",
    });
  });

  it("stores the complete file inventory in chunks, and coverage counts that add up", async () => {
    const scan = (await readDoc(scanPath()))!;
    const discovered = Object.keys(repoFiles).length;
    expect(coverageBuckets(scan.coverage)).toEqual({
      discovered,
      fullyAnalyzed: expect.any(Number),
      partiallyAnalyzed: expect.any(Number),
      unsupported: 1, // scripts/deploy.rb
      skipped: 2, // .env (possible secret), public/logo.png (binary)
      failed: 1, // src/broken.ts (parse error)
    });
    const b = coverageBuckets(scan.coverage);
    expect(b.fullyAnalyzed! + b.partiallyAnalyzed! + b.unsupported + b.skipped + b.failed).toBe(
      discovered,
    );

    // Every listed file has exactly one stored coverage entry (chunked documents, never one huge document).
    const chunks = await listDocs(`${scanPath()}/fileCoverage`);
    const entries = chunks.flatMap(
      (c) => c.entries as { path: string; status: string; reason: string | null }[],
    );
    expect(new Set(entries.map((e) => e.path))).toEqual(new Set(Object.keys(repoFiles)));
    expect(entries).toHaveLength(discovered);
    expect(entries.find((e) => e.path === ".env")).toMatchObject({
      status: "skipped",
      reason: "possible_secret",
    });
    expect(entries.find((e) => e.path === "src/broken.ts")).toMatchObject({
      status: "failed",
      reason: "parse_error",
    });
    // More than one 500-write batch of per-file summaries landed.
    expect((await listDocs(`${scanPath()}/codeFiles`)).length).toBeGreaterThan(500);
  });

  it("stores warnings for the partial failure", async () => {
    const scan = (await readDoc(scanPath()))!;
    expect((scan.warnings as { code: string }[]).map((w) => w.code)).toContain("PARTIAL_COVERAGE");
  });
});

describe("findings, classifications, evidence and AI explanations", () => {
  it("stores unused-code findings with usage, evidence, confidence, risk, location and commit", async () => {
    expect(
      await findingFor("unused_declaration", "src/lib/money.ts", "legacyFormat"),
    ).toMatchObject({
      organizationId: orgId,
      repositoryId,
      scanId,
      branch: "main",
      commitSha: INITIAL_SHA,
      startLine: 9,
      symbolKind: "function",
      usageStatus: "confirmed_unused",
      isUsed: false,
      referenceCount: 0,
      evidence: "strong",
      actionable: true,
      deletionRisk: "low",
      status: "open",
    });
    const entity = await findingFor("unused_file", "src/entities/user.entity.ts");
    expect(entity).toMatchObject({ isUsed: null, evidence: "weak", actionable: false });
    expect((entity.related as { path: string }[]).map((r) => r.path)).toContain("ormconfig.json");
    expect(entity.createdAt).toBeInstanceOf(Timestamp);
    // Used code is never stored as a finding; the 700 re-exported modules produce none.
    const all = await codeFindings();
    expect(all.filter((f) => String(f.filePath).startsWith("src/modules/"))).toEqual([]);
  });

  it("stores AI explanations next to the deterministic result, which they never change", async () => {
    const f = await findingFor("unused_declaration", "src/lib/money.ts", "legacyFormat");
    expect(f.aiSummary).toMatchObject({
      status: "succeeded",
      summary: "A helper nothing in the repository calls.",
      recommendation: "investigate",
      provider: "fake",
      model: "fake-model-1",
    });
    expect(f.aiSummary.generatedAt).toBeInstanceOf(Timestamp);
    expect(f).toMatchObject({ isUsed: false, actionable: true });
  });

  it("stores the repository-level AI summary on the scan, citing only real findings", async () => {
    const summary = (await readDoc(scanPath()))!.aiSummary as { status: string; keyPoints: { refs: { kind: string; id: string }[] }[]; droppedReferences: number; generatedAt: unknown; basis: Record<string, number> };
    expect(summary).toMatchObject({ status: "succeeded", overview: "Unused helpers were found; coverage was partial.", droppedReferences: 1, provider: "fake", promptVersion: "scan-summary-v1" });
    expect(summary.generatedAt).toBeInstanceOf(Timestamp);
    const ids = new Set((await codeFindings()).map((f) => f.id));
    const [ref] = summary.keyPoints[0]!.refs;
    expect(ref).toMatchObject({ kind: "code_finding" });
    expect(ids.has(ref!.id)).toBe(true);
    expect(summary.basis.sentCodeFindings).toBeLessThanOrEqual(summary.basis.codeFindings!);
  });

  it("stores the CSV report in Storage, with its path, hash and size on the scan (not in Firestore)", async () => {
    const scan = (await readDoc(scanPath()))!;
    expect(scan.report).toMatchObject({
      path: `organizations/${orgId}/reports/scan-${scanId}.csv`,
    });
    const [bytes] = await getStorage(app).bucket(BUCKET).file(scan.report.path).download();
    const [meta] = await getStorage(app).bucket(BUCKET).file(scan.report.path).getMetadata();
    expect(meta.contentType).toBe("text/csv");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(scan.report.sha256);
    expect(bytes.length).toBe(scan.report.bytes);
    const lines = bytes
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimEnd()
      .split("\r\n");
    expect(lines.length - 1).toBe(scan.report.rows);
    expect(JSON.stringify(scan)).not.toContain("legacyFormat"); // report rows aren't copied into the scan document
  });
});

describe("cleanup decisions, branches, commits, checks and merges", () => {
  let mergedPrId: string;

  it("stores a proposal, the approval, the cleanup branch and commit, check results and the merge confirmed by GitHub", async () => {
    const finding = await findingFor("unused_declaration", "src/lib/money.ts", "legacyFormat");
    const { patchId } = await services.codeCleanup.propose(maintainer, orgId, {
      codeFindingIds: [finding.id],
    });
    const proposal = (await readDoc(`organizations/${orgId}/patches/${patchId}`))!;
    expect(proposal).toMatchObject({
      kind: "code",
      status: "ready",
      codeFindingIds: [finding.id],
      repositoryId,
      branch: "main",
    });

    const created = await services.codeCleanup.accept(maintainer, orgId, {
      patchId,
      reviewedDiff: true,
    });
    expect(created).toMatchObject({ status: "open" });
    mergedPrId = pullRequestIdForPatch(patchId);
    expect((await readDoc(`organizations/${orgId}/patches/${patchId}`))!).toMatchObject({
      approvedBy: maintainer.uid,
    });

    sim.world.checkRuns = [
      { name: "build", status: "completed", conclusion: "success", html_url: null },
    ];
    const pr = (await readDoc(`organizations/${orgId}/pullRequests/${mergedPrId}`))!;
    expect(pr).toMatchObject({
      kind: "code",
      status: "open",
      baseBranch: "main",
      baseCommitSha: INITIAL_SHA,
      externalNumber: 101,
      linesDeleted: 4,
    });
    expect(pr.headBranch).toMatch(/^scancodeflag\/cleanup-/);
    expect(pr.headCommitSha).toBe(sim.headOf(pr.headBranch));
    expect(pr.committedFiles).toEqual([
      expect.objectContaining({ path: "src/lib/money.ts", status: "modified", deletions: 4 }),
    ]);

    const readiness = await services.pullRequests.readiness(viewer, orgId, mergedPrId);
    expect(readiness).toMatchObject({ ready: true });
    await services.pullRequests.accept(maintainer, orgId, mergedPrId, {
      approve: true,
      confirmFlagKey: "main",
    });
    const merged = (await readDoc(`organizations/${orgId}/pullRequests/${mergedPrId}`))!;
    expect(merged).toMatchObject({
      status: "merged",
      mergedBy: maintainer.uid,
      mergeCommitSha: sim.headOf("main"),
    });
    expect(merged.mergedAt).toBeInstanceOf(Timestamp);
    expect(merged.checks).toMatchObject({ state: "success" });
    expect((await readDoc(`organizations/${orgId}/codeFindings/${finding.id}`))!).toMatchObject({
      status: "resolved",
      resolution: "merged",
    });
  });

  it("keeps a file finding review-only while another file couldn't be parsed (its imports are unknown)", async () => {
    expect(await findingFor("unused_file", "src/orphan.ts")).toMatchObject({
      actionable: false,
      isUsed: null,
    });
  });

  it("stores a rejection with who decided and why, and changes nothing on GitHub", async () => {
    const orphan = await findingFor("unused_import", "src/index.ts", "unusedHelper");
    const { patchId } = await services.codeCleanup.propose(maintainer, orgId, {
      codeFindingIds: [orphan.id],
    });
    const writesBefore = sim.world.writes.length;
    await services.codeCleanup.reject(maintainer, orgId, {
      patchId,
      reason: "Loaded by an external job",
    });
    expect(sim.world.writes.length).toBe(writesBefore);
    expect((await readDoc(`organizations/${orgId}/patches/${patchId}`))!).toMatchObject({
      status: "rejected",
      rejectedBy: maintainer.uid,
      rejectionReason: "Loaded by an external job",
    });
    expect((await readDoc(`organizations/${orgId}/codeFindings/${orphan.id}`))!).toMatchObject({
      status: "rejected",
      statusChangedBy: maintainer.uid,
    });
  });

  it("audits the decisions", async () => {
    const actions = (await listDocs(`organizations/${orgId}/auditLogs`)).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(["scan.requested", "pull_request.opened", "pull_request.merged"]),
    );
  });
});

describe("authorization in the backend", () => {
  it("refuses viewers and members of other organizations", async () => {
    await expectCode(services.scans.start(viewer, orgId, { repositoryId }), "permission-denied");
    await expectCode(services.scans.start(outsider, orgId, { repositoryId }), "permission-denied");
    const legacy = await findingFor("unused_export", "src/lib/money.ts", "CURRENCY");
    await expectCode(
      services.codeCleanup.propose(viewer, orgId, { codeFindingIds: [legacy.id] }),
      "permission-denied",
    );
    await expectCode(
      services.codeCleanup.propose(outsider, orgId, { codeFindingIds: [legacy.id] }),
      "permission-denied",
    );
    // Nothing of this organization lands in the other one.
    expect(await listDocs(`organizations/${otherOrgId}/codeFindings`)).toEqual([]);
    expect(await listDocs(`organizations/${otherOrgId}/scans`)).toEqual([]);
  });
});

describe("after a refresh (a new Admin app and new services)", () => {
  it("reads back the same scan history, findings and pull requests", async () => {
    const fresh = initializeApp({ projectId: PROJECT_ID }, `pipeline-refresh-${RUN}`);
    try {
      const freshServices = createDomainServices(realAdminDataStore(getFirestore(fresh)));
      const scans = await freshServices.repos.scans.listFiltered(
        orgId,
        { repositoryId },
        { limit: 10 },
      );
      expect(scans.items.map((s) => s.id)).toContain(scanId);
      const scan = (await freshServices.repos.scans.get(orgId, scanId))!.data;
      expect(scan).toMatchObject({ status: "partially_completed", commitSha: INITIAL_SHA });
      expect(scan.completedAt).toBeInstanceOf(Date);
      const findings = await freshServices.repos.codeFindings.listAll(
        orgId,
        { equals: { scanId }, sort: { field: "confidence", direction: "desc" } },
        5000,
      );
      expect(findings.items.length).toBe(
        (await codeFindings()).filter((f) => f.scanId === scanId).length,
      );
      const prs = await freshServices.repos.pullRequests.listFiltered(orgId, {}, { limit: 100 });
      expect(prs.items.map((p) => p.data.status)).toContain("merged");
    } finally {
      await deleteApp(fresh);
    }
  });
});

describe("limits and secrets across everything stored", () => {
  async function allDocs(path: string): Promise<{ path: string; data: DocumentData }[]> {
    const out: { path: string; data: DocumentData }[] = [];
    const visit = async (docPath: string) => {
      const snap = await reader.doc(docPath).get();
      if (snap.exists) out.push({ path: docPath, data: snap.data()! });
      for (const col of await reader.doc(docPath).listCollections()) {
        for (const ref of await col.listDocuments()) await visit(ref.path);
      }
    };
    await visit(path);
    return out;
  }

  it("keeps every document well under Firestore's 1 MiB limit", async () => {
    const docs = await allDocs(`organizations/${orgId}`);
    expect(docs.length).toBeGreaterThan(700);
    const sizes = docs.map((d) => ({
      path: d.path,
      bytes: Buffer.byteLength(JSON.stringify(d.data)),
    }));
    const largest = sizes.reduce((a, b) => (b.bytes > a.bytes ? b : a));
    expect(largest.bytes, largest.path).toBeLessThan(900_000);
  });

  it("never stores credentials, tokens or skipped secrets (Firestore and Storage)", async () => {
    const docs = await allDocs(`organizations/${orgId}`);
    const text = JSON.stringify(docs);
    const scan = (await readDoc(scanPath()))!;
    const [csv] = await getStorage(app).bucket(BUCKET).file(scan.report.path).download();
    for (const haystack of [text, csv.toString("utf8")]) {
      expect(haystack).not.toContain(ENV_SECRET);
      expect(haystack).not.toMatch(/ghs_[A-Za-z0-9_]+|ghu_[A-Za-z0-9_]+/);
      expect(haystack).not.toContain("PRIVATE KEY");
      expect(haystack).not.toContain("app-client-secret-not-stored");
    }
    const integration = (await readDoc(`organizations/${orgId}/integrations/github`))!;
    expect(Object.keys(integration).filter((k) => /token|secret|key/i.test(k))).toEqual([]);
  });
});
