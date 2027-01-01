// @vitest-environment node
import { createHash, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { installationClaimDoc, orgCollection, orgDoc } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import { GitHubWebhookService } from "@/domain/integrations/github-webhooks";
import {
  ProviderError,
  ProviderPermissionError,
  ProviderValidationError,
  type FileChange,
  type ProviderConnection,
  type ProviderPullRequest,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import type { FindingDraft } from "@/domain/models";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { createDomainServices } from "@/domain/services";
import type { GitProviderGateway } from "@/domain/services/pull-request-service";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { mockGitHub } from "../support/mock-github";
import { actors, connectRepo, ORG, OTHER_ORG } from "../support/seed";

const PINNED_COMMIT = "b".repeat(40);

/**
 * Phase 6: accept (merge) and decline, against a simulated GitHub that
 * enforces what real GitHub enforces: a merge pinned to a head SHA fails if
 * the branch moved, mergeability and protection come from GitHub, and
 * branch-protection refusals arrive as 405s. No real repository is touched.
 */

const NOW = new Date("2026-09-01T12:00:00Z");
const sha = (s: string) => createHash("sha1").update(s).digest("hex");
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
};

interface FakePull extends ProviderPullRequest {
  head: string;
}

/** GitHub as seen by the App: branches move, PR state and mergeability live here. */
class FakeGitHub implements RepositoryProvider {
  readonly id = "github" as const;
  files = { ...FILES };
  branches = new Map<string, string>([["main", sha("main-0")]]);
  pulls: FakePull[] = [];
  calls: string[] = [];
  mergeableState = "clean";
  mergeable: boolean | null = true;
  failMerge: Error | null = null;
  failRead: Error | null = null;

  async readFile(_c: ProviderConnection, _r: RepoRef, path: string) {
    const content = this.files[path];
    return content === undefined
      ? null
      : { path, sha: "x", size: content.length, content, truncated: false };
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
    input: { branch: string; changes: FileChange[] },
  ) {
    const next = sha(
      `${input.branch}:${this.branches.get(input.branch)}:${input.changes.map((c) => c.content).join()}`,
    );
    this.branches.set(input.branch, next);
    return { commitSha: next };
  }
  async createPullRequest(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { title: string; head: string; base: string; draft?: boolean },
  ) {
    const number = 100 + this.pulls.length + 1;
    const pull: FakePull = {
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      state: "open",
      draft: !!input.draft,
      title: input.title,
      headBranch: input.head,
      baseBranch: input.base,
      mergeable: true,
      updatedAt: null,
      head: input.head,
    };
    this.pulls.push(pull);
    return this.view(pull);
  }
  async getPullRequest(_c: ProviderConnection, _r: RepoRef, number: number) {
    this.calls.push(`get:${number}`);
    if (this.failRead) throw this.failRead;
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull) throw new ProviderError("Not found", 404);
    return this.view(pull);
  }
  async mergePullRequest(
    _c: ProviderConnection,
    _r: RepoRef,
    number: number,
    input: { sha: string; method: string },
  ) {
    this.calls.push(`merge:${number}:${input.sha}:${input.method}`);
    if (this.failMerge) throw this.failMerge;
    const pull = this.pulls.find((p) => p.number === number)!;
    if (pull.state !== "open")
      throw new ProviderError("GitHub: Pull Request is not mergeable", 405);
    if (this.branches.get(pull.head) !== input.sha)
      throw new ProviderValidationError(
        "GitHub: Head branch was modified. Review and try the merge again.",
      );
    pull.state = "merged";
    pull.mergeCommitSha = sha(`merge:${number}`);
    return { merged: true, sha: pull.mergeCommitSha, message: "Pull Request successfully merged" };
  }
  async closePullRequest(_c: ProviderConnection, _r: RepoRef, number: number) {
    this.calls.push(`close:${number}`);
    const pull = this.pulls.find((p) => p.number === number)!;
    if (pull.state === "open") pull.state = "closed";
    return this.view(pull);
  }
  /** Someone pushes to the cleanup branch on GitHub. */
  push(branch: string) {
    this.branches.set(branch, sha(`${branch}:pushed:${Math.random()}`));
  }
  private view(p: FakePull): ProviderPullRequest {
    return {
      ...p,
      headSha: this.branches.get(p.head) ?? null,
      mergeable: p.state === "open" ? this.mergeable : null,
      mergeableState: p.state === "open" ? this.mergeableState : null,
    };
  }
  getInstallation = async () => ({
    installationId: "42",
    accountLogin: "acme",
    accountType: "Organization" as const,
    repositorySelection: "selected" as const,
    suspended: false,
  });
  listRepositories = async () => ({ items: [], nextPage: null });
  getRepository = async () => {
    throw new Error("not used");
  };
  listBranches = async () => ({ items: [], nextPage: null });
  detectLanguages = async () => ({});
  listFiles = async () => ({ entries: [], truncated: false });
}

let store: MemoryDataStore;
let github: FakeGitHub;
let services: ReturnType<typeof createDomainServices>;
let repositoryId: string;

const expectCode = (p: Promise<unknown>, code: string, message?: RegExp) =>
  expect(p).rejects.toMatchObject({
    code,
    ...(message ? { message: expect.stringMatching(message) } : {}),
  });
const findingId = () =>
  findingIdFor("fully_rolled_out", flagIdForKey("new_checkout"), repositoryId, "main");
const prDoc = async (id: string) => (await services.repos.pullRequests.get(ORG, id))!.data;
const actions = async () =>
  (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);
const accept = (extra: Record<string, unknown> = {}) => ({
  approve: true,
  confirmFlagKey: "new_checkout",
  ...extra,
});
const decline = (closeOnGitHub: boolean) => ({
  confirm: true,
  closeOnGitHub,
  reason: "Not now, still evaluating",
});

function addMember(org: string, uid: string, role: string) {
  store.docs.set(orgDoc(org, "members", uid).path, {
    organizationId: org,
    uid,
    role,
    email: `${uid}@acme.dev`,
    displayName: uid,
    joinedAt: NOW,
    invitedBy: null,
  });
}

function draft(): FindingDraft {
  return {
    flagKey: "new_checkout",
    repositoryId,
    branch: "main",
    scanId: "scan-1",
    type: "fully_rolled_out",
    classification: "review_required",
    risk: "low",
    score: 82,
    explanation: "Served ON for 100% of production evaluations for 60 days.",
    healthClassification: "abandoned",
    confidence: 0.9,
    permanentState: "enabled",
    referenceCount: 1,
    sourceReferences: [
      {
        filePath: "src/checkout.ts",
        line: 5,
        column: 7,
        snippet: 'if (isEnabled("new_checkout")) {',
        language: "typescript",
        detectionMethod: "generic:isEnabled",
        negated: false,
        conditional: true,
        inTest: false,
      },
    ],
    usageSummary: {
      windowDays: 60,
      evaluationCount: 5000,
      enabledEvaluations: 5000,
      lastEvaluatedAt: NOW,
      environments: [
        { name: "production", evaluations: 5000, enabledEvaluations: 5000, lastEvaluatedAt: NOW },
      ],
    },
  };
}

/** Finding → cleanup approved → patch → diff approved → PR opened. */
async function openPullRequest() {
  await services.findings.act(actors.maintainer, ORG, findingId(), { action: "approve_cleanup" });
  const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
    findingId: findingId(),
  });
  await services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true });
  const created = await services.pullRequests.create(actors.maintainer, ORG, {
    patchId,
    approve: true,
    confirmFlagKey: "new_checkout",
  });
  expect(created.status).toBe("open");
  return { prId: created.pullRequestId, patchId };
}

beforeEach(async () => {
  store = new MemoryDataStore(() => NOW);
  github = new FakeGitHub();
  const sources: ScanSourceFactory = {
    // Reading at the pinned commit returns that commit's files, like GitHub; the branch reads the current ones.
    open: async (_org, _repo, ref) => new InMemoryRepositorySource(ref === PINNED_COMMIT ? FILES : github.files, PINNED_COMMIT),
  };
  const gateway: GitProviderGateway = {
    forRepository: async () => ({
      provider: github,
      connection: { provider: "github", installationId: "42" },
      repo: { owner: "acme", name: "web" },
    }),
  };
  services = createDomainServices(
    store,
    new MemoryFileStore(),
    () => NOW,
    undefined,
    sources,
    gateway,
    "https://flags.example.com",
  );
  for (const [uid, role] of [
    ["admin", "admin"],
    ["maint", "maintainer"],
    ["maint2", "maintainer"],
    ["viewer", "viewer"],
  ] as const)
    addMember(ORG, uid, role);
  addMember(OTHER_ORG, "outsider", "admin");
  repositoryId = await connectRepo(services);
  await services.flags.recordObservations(ORG, [
    { key: "new_checkout", repositoryId, branch: "main", referenceCount: 1, source: "scan" },
  ]);
  await services.findings.recordDrafts(ORG, [draft()]);
});

describe("pull request creation records what a merge needs", () => {
  it("stores branches, base and head SHAs, the artifact hash, and opens nothing twice", async () => {
    const { prId, patchId } = await openPullRequest();
    const pr = await prDoc(prId);
    const patch = (await services.repos.patches.get(ORG, patchId))!.data;
    expect(pr).toMatchObject({
      status: "open",
      baseBranch: "main",
      baseCommitSha: sha("main-0"),
      headCommitSha: github.branches.get(pr.headBranch),
      artifactSha256: patch.artifact!.sha256,
      decision: null,
      mergeCommitSha: null,
    });
    expect(github.branches.get("main")).toBe(sha("main-0")); // the target branch was never written
    const again = await services.pullRequests.create(actors.maintainer, ORG, {
      patchId,
      approve: true,
      confirmFlagKey: "new_checkout",
    });
    expect(again).toMatchObject({ pullRequestId: prId, created: false });
    expect(github.pulls).toHaveLength(1);
    expect(pr.description).toContain("TYPECHECK");
  });
});

describe("accept and merge", () => {
  it("merges exactly the reviewed head commit and records GitHub's merge commit", async () => {
    const { prId, patchId } = await openPullRequest();
    const head = (await prDoc(prId)).headCommitSha!;
    const result = await services.pullRequests.accept(actors.maintainer2, ORG, prId, accept());
    expect(result).toEqual({
      status: "merged",
      merged: true,
      mergeCommitSha: sha("merge:101"),
      alreadyMerged: false,
    });
    expect(github.calls).toContain(`merge:101:${head}:squash`);
    expect(await prDoc(prId)).toMatchObject({
      status: "merged",
      mergeCommitSha: sha("merge:101"),
      decision: "accepted",
      decidedBy: actors.maintainer2.uid,
      mergeError: null,
    });
    expect((await services.repos.findings.get(ORG, findingId()))!.data.status).toBe("resolved");
    expect(await actions()).toEqual(
      expect.arrayContaining(["pull_request.accepted", "pull_request.merged", "finding.resolved"]),
    );
    expect((await services.repos.patches.get(ORG, patchId))!.data.status).toBe("approved");

    // A repeated request doesn't merge again.
    const calls = github.calls.filter((c) => c.startsWith("merge")).length;
    expect(
      await services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
    ).toMatchObject({ alreadyMerged: true });
    expect(github.calls.filter((c) => c.startsWith("merge")).length).toBe(calls);
  });

  it("refuses when commits were pushed after review, without merging", async () => {
    const { prId } = await openPullRequest();
    github.push((await prDoc(prId)).headBranch);
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /New commits were pushed .* after review/,
    );
    const pr = await prDoc(prId);
    expect(pr).toMatchObject({
      status: "open",
      decision: null,
      mergeError: expect.objectContaining({ code: "HEAD_MODIFIED" }),
    });
    expect(pr.remoteHeadSha).toBe(github.branches.get(pr.headBranch));
    expect(github.calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it.each([
    ["blocked", /branch protection blocks the merge: required reviews or required status checks/],
    ["behind", /behind the target branch/],
    ["dirty", /merge conflicts/],
    ["unstable", /status checks are failing/],
  ])("respects GitHub's mergeable_state %s (never merges)", async (state, message) => {
    const { prId } = await openPullRequest();
    github.mergeableState = state;
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      message,
    );
    expect(await prDoc(prId)).toMatchObject({ status: "open", mergeableState: state });
    expect(github.calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it("waits while GitHub is still computing mergeability", async () => {
    const { prId } = await openPullRequest();
    github.mergeable = null;
    github.mergeableState = "unknown";
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "unavailable",
      /still checking/,
    );
  });

  it("keeps the PR open with GitHub's reason when branch protection refuses the merge itself", async () => {
    const { prId } = await openPullRequest();
    github.failMerge = new ProviderError(
      "GitHub: At least 1 approving review is required by reviewers with write access.",
      405,
    );
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /At least 1 approving review is required.*stays open/,
    );
    const pr = await prDoc(prId);
    expect(pr).toMatchObject({
      status: "open",
      mergeCommitSha: null,
      mergeError: expect.objectContaining({ code: "MERGE_CONFLICT" }),
    });
    expect(await actions()).toContain("pull_request.merge_failed");
    expect(await actions()).not.toContain("pull_request.merged");
  });

  it("reports missing GitHub permissions and API failures without changing state", async () => {
    const { prId } = await openPullRequest();
    github.failMerge = new ProviderPermissionError(
      "GitHub: Resource not accessible by integration",
    );
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "permission-denied",
      /isn't allowed to merge/,
    );
    github.failMerge = null;
    github.failRead = new ProviderError("GitHub request failed (503)", 503);
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "unavailable",
    );
    expect((await prDoc(prId)).status).toBe("open");
  });

  it("requires the merge permission, the explicit confirmation, and an unchanged approved patch", async () => {
    const { prId, patchId } = await openPullRequest();
    await expectCode(
      services.pullRequests.accept(actors.viewer, ORG, prId, accept()),
      "permission-denied",
    );
    await expectCode(
      services.pullRequests.accept(actors.outsider, ORG, prId, accept()),
      "permission-denied",
    );
    await expectCode(
      services.pullRequests.accept(actors.outsider, OTHER_ORG, prId, accept()),
      "not-found",
    );
    await expectCode(
      services.pullRequests.accept(
        actors.maintainer2,
        ORG,
        prId,
        accept({ confirmFlagKey: "other" }),
      ),
      "invalid-argument",
    );
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, {
        confirmFlagKey: "new_checkout",
      }),
      "invalid-argument",
    );
    // Regenerating supersedes the approved patch: the PR's patch is no longer the approved one.
    await services.patches.generate(actors.maintainer, ORG, { findingId: findingId() });
    expect((await services.repos.patches.get(ORG, patchId))!.data.status).toBe("superseded");
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /no longer approved/,
    );
    expect(github.calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it("refuses a PR retargeted to another base branch", async () => {
    const { prId } = await openPullRequest();
    github.pulls[0]!.baseBranch = "release";
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /now targets release/,
    );
  });
});

describe("decline", () => {
  it("closes on GitHub when asked, rejects the patch and the cleanup, and blocks any later merge", async () => {
    const { prId, patchId } = await openPullRequest();
    expect(
      await services.pullRequests.decline(actors.maintainer2, ORG, prId, decline(true)),
    ).toEqual({ status: "closed", closedOnGitHub: true, alreadyDeclined: false });
    expect(github.calls).toContain("close:101");
    expect(await prDoc(prId)).toMatchObject({
      status: "closed",
      decision: "declined",
      decidedBy: actors.maintainer2.uid,
      decisionReason: "Not now, still evaluating",
    });
    expect((await services.repos.patches.get(ORG, patchId))!.data.status).toBe("rejected");
    expect((await services.repos.findings.get(ORG, findingId()))!.data.status).toBe("rejected");
    expect(await actions()).toContain("pull_request.declined");
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /declined/,
    );
    expect(
      await services.pullRequests.decline(actors.maintainer2, ORG, prId, decline(true)),
    ).toMatchObject({ alreadyDeclined: true });
    expect(github.calls.filter((c) => c.startsWith("close"))).toHaveLength(1);
  });

  it("can leave the PR open on GitHub for discussion; ScanCodeFlag still never merges it", async () => {
    const { prId } = await openPullRequest();
    expect(
      await services.pullRequests.decline(actors.maintainer2, ORG, prId, decline(false)),
    ).toMatchObject({ status: "open", closedOnGitHub: false });
    expect(github.calls.some((c) => c.startsWith("close"))).toBe(false);
    expect(github.pulls[0]!.state).toBe("open");
    await expectCode(
      services.pullRequests.accept(actors.maintainer2, ORG, prId, accept()),
      "conflict",
      /declined/,
    );
  });

  it("can't decline what GitHub already merged, and records the merge", async () => {
    const { prId } = await openPullRequest();
    github.pulls[0]!.state = "merged";
    github.pulls[0]!.mergeCommitSha = sha("merged-elsewhere");
    await expectCode(
      services.pullRequests.decline(actors.maintainer2, ORG, prId, decline(true)),
      "conflict",
      /merged on GitHub/,
    );
    expect(await prDoc(prId)).toMatchObject({
      status: "merged",
      mergeCommitSha: sha("merged-elsewhere"),
    });
  });

  it("requires confirmation, a reason and the permission", async () => {
    const { prId } = await openPullRequest();
    await expectCode(
      services.pullRequests.decline(actors.viewer, ORG, prId, decline(true)),
      "permission-denied",
    );
    await expectCode(
      services.pullRequests.decline(actors.maintainer2, ORG, prId, {
        closeOnGitHub: true,
        reason: "x",
      }),
      "invalid-argument",
    );
    expect(github.calls.some((c) => c.startsWith("close"))).toBe(false);
  });
});

describe("webhooks trigger a re-read from GitHub", () => {
  let webhooks: GitHubWebhookService;
  const prEvent = (number: number, action = "closed", installation = 42) => ({
    action,
    installation: { id: installation },
    repository: { id: 1, name: "web", owner: { login: "acme" } },
    pull_request: { number, merged: true, state: "closed" },
  });
  beforeEach(() => {
    webhooks = new GitHubWebhookService(store, services.repos, services.pullRequests);
    store.docs.set(installationClaimDoc("42").path, {
      organizationId: ORG,
      provider: "github",
      claimedBy: "admin",
      createdAt: NOW,
    });
  });

  it("records a merge made on GitHub, from GitHub's answer rather than the payload", async () => {
    const { prId } = await openPullRequest();
    // The payload claims merged, but GitHub says the PR is still open: nothing changes.
    expect(await webhooks.handle("delivery-0001", "pull_request", prEvent(101))).toEqual({
      result: "processed",
      synced: 1,
    });
    expect((await prDoc(prId)).status).toBe("open");
    github.pulls[0]!.state = "merged";
    github.pulls[0]!.mergeCommitSha = sha("merged-on-github");
    await webhooks.handle("delivery-0002", "pull_request", prEvent(101));
    expect(await prDoc(prId)).toMatchObject({
      status: "merged",
      mergeCommitSha: sha("merged-on-github"),
    });
  });

  it("skips redelivered events, unknown installations and other repositories", async () => {
    await openPullRequest();
    await webhooks.handle("delivery-1000", "pull_request", prEvent(101));
    const reads = github.calls.filter((c) => c.startsWith("get")).length;
    expect(await webhooks.handle("delivery-1000", "pull_request", prEvent(101))).toEqual({
      result: "duplicate",
    });
    expect(github.calls.filter((c) => c.startsWith("get")).length).toBe(reads);
    expect(
      await webhooks.handle("delivery-1001", "pull_request", prEvent(101, "closed", 999)),
    ).toEqual({ result: "ignored", reason: "installation not linked" });
    expect(
      await webhooks.handle("delivery-1002", "pull_request", {
        ...prEvent(101),
        repository: { id: 2, name: "other", owner: { login: "acme" } },
      }),
    ).toEqual({ result: "ignored", reason: "repository not connected" });
    expect(await webhooks.handle("x", "pull_request", prEvent(101))).toMatchObject({
      result: "ignored",
    });
    expect(
      await webhooks.handle("delivery-1003", "pull_request", { nonsense: true }),
    ).toMatchObject({ result: "ignored" });
  });

  it("re-reads PRs named in check events (mergeability changes)", async () => {
    const { prId } = await openPullRequest();
    github.mergeableState = "blocked";
    await webhooks.handle("delivery-2000", "check_suite", {
      action: "completed",
      installation: { id: 42 },
      repository: { id: 1, name: "web", owner: { login: "acme" } },
      check_suite: { pull_requests: [{ number: 101 }] },
    });
    expect((await prDoc(prId)).mergeableState).toBe("blocked");
  });

  it("applies uninstall, suspend and unsuspend to the linked integration", async () => {
    store.docs.set(orgDoc(ORG, "integrations", "github").path, {
      organizationId: ORG,
      provider: "github",
      installationId: "42",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "selected",
      status: "active",
      connectedBy: "admin",
      authorizedBy: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const status = async () => (await services.repos.integrations.get(ORG, "github"))!.data.status;
    await webhooks.handle("delivery-3000", "installation", {
      action: "suspend",
      installation: { id: 42 },
    });
    expect(await status()).toBe("suspended");
    await webhooks.handle("delivery-3001", "installation", {
      action: "unsuspend",
      installation: { id: 42 },
    });
    expect(await status()).toBe("active");
    await webhooks.handle("delivery-3002", "installation", {
      action: "deleted",
      installation: { id: 42 },
    });
    expect(await status()).toBe("removed");
    expect(await store.get(installationClaimDoc("42"))).toBeNull();
  });
});

describe("GitHub REST calls for merge and close (mocked HTTP)", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const HEAD = "a".repeat(40);
  function provider(routes: Parameters<typeof mockGitHub>[0]) {
    const gh = mockGitHub({
      "POST /app/installations/42/access_tokens": {
        status: 201,
        body: { token: "ghs_x", expires_at: "2030-01-01T00:00:00Z" },
      },
      ...routes,
    });
    const auth = new GitHubAppAuth({
      appId: "1",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl: gh.fetchImpl,
    });
    return {
      gh,
      p: new GitHubRepositoryProvider({
        apiUrl: "https://api.github.com",
        auth,
        fetchImpl: gh.fetchImpl,
        sleep: async () => undefined,
      }),
    };
  }
  const conn = { provider: "github" as const, installationId: "42" };
  const repo = { owner: "acme", name: "web" };

  it("merges with the pinned head SHA and method", async () => {
    const { gh, p } = provider({
      "PUT /repos/acme/web/pulls/7/merge": {
        body: { merged: true, sha: "b".repeat(40), message: "Pull Request successfully merged" },
      },
    });
    expect(
      await p.mergePullRequest(conn, repo, 7, {
        sha: HEAD,
        method: "squash",
        commitTitle: "Remove flag (#7)",
      }),
    ).toEqual({ merged: true, sha: "b".repeat(40), message: "Pull Request successfully merged" });
    expect(gh.callsTo("PUT /repos/acme/web/pulls/7/merge")[0]!.body).toEqual({
      sha: HEAD,
      merge_method: "squash",
      commit_title: "Remove flag (#7)",
    });
  });

  it("keeps GitHub's reason on 405, maps a moved head (409) and refuses partial SHAs", async () => {
    const blocked = provider({
      "PUT /repos/acme/web/pulls/7/merge": {
        status: 405,
        body: { message: 'Required status check "ci" is expected.' },
      },
    });
    await expect(
      blocked.p.mergePullRequest(conn, repo, 7, { sha: HEAD, method: "merge" }),
    ).rejects.toMatchObject({
      status: 405,
      message: 'GitHub: Required status check "ci" is expected.',
    });
    const moved = provider({
      "PUT /repos/acme/web/pulls/7/merge": {
        status: 409,
        body: { message: "Head branch was modified. Review and try the merge again." },
      },
    });
    await expect(
      moved.p.mergePullRequest(conn, repo, 7, { sha: HEAD, method: "merge" }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
    await expect(
      moved.p.mergePullRequest(conn, repo, 7, { sha: "abc123", method: "merge" }),
    ).rejects.toThrow(/full head commit SHA/);
  });

  it("closes with PATCH state=closed, and reports head SHA, mergeable_state and merge commit only once merged", async () => {
    const pull = (o: Record<string, unknown>) => ({
      number: 7,
      html_url: "https://github.com/acme/web/pull/7",
      state: "open",
      merged_at: null,
      title: "t",
      head: { ref: "ffm/x", sha: HEAD },
      base: { ref: "main" },
      mergeable: true,
      mergeable_state: "blocked",
      merge_commit_sha: "c".repeat(40),
      updated_at: null,
      ...o,
    });
    const { gh, p } = provider({
      "PATCH /repos/acme/web/pulls/7": { body: pull({ state: "closed" }) },
      "GET /repos/acme/web/pulls/7": [
        { body: pull({}) },
        { body: pull({ state: "closed", merged_at: "2026-09-02T00:00:00Z" }) },
      ],
    });
    expect((await p.closePullRequest(conn, repo, 7)).state).toBe("closed");
    expect(gh.callsTo("PATCH /repos/acme/web/pulls/7")[0]!.body).toEqual({ state: "closed" });
    expect(await p.getPullRequest(conn, repo, 7)).toMatchObject({
      state: "open",
      headSha: HEAD,
      mergeableState: "blocked",
      mergeCommitSha: null,
    });
    expect(await p.getPullRequest(conn, repo, 7)).toMatchObject({
      state: "merged",
      mergeCommitSha: "c".repeat(40),
    });
  });
});
