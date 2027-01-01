// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { orgCollection, orgDoc } from "@/domain/data/collections";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import {
  ProviderError,
  ProviderValidationError,
  type FileChange,
  type ProviderConnection,
  type ProviderPullRequest,
  type PullRequestState,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import type { FindingDraft } from "@/domain/models";
import {
  cleanupBranchName,
  code,
  plain,
  pullRequestBody,
  pullRequestTitle,
} from "@/domain/pull-requests/body";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { createDomainServices } from "@/domain/services";
import {
  pullRequestIdForPatch,
  type GitProviderGateway,
} from "@/domain/services/pull-request-service";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { mockGitHub } from "../support/mock-github";
import { actors, connectRepo, ORG, OTHER_ORG } from "../support/seed";

const PINNED_COMMIT = "b".repeat(40);

const NOW = new Date("2026-09-01T12:00:00Z");
const APP_URL = "https://flags.example.com";
const BASE_FILES: Record<string, string> = {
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
const EXPECTED_CHECKOUT = [
  'import { newCheckout } from "./impl";',
  "",
  "export function checkout() {",
  "  newCheckout();",
  "}",
  "",
].join("\n");

// ---------------------------------------------------------------- in-memory "GitHub"

type Call = { op: string; args: unknown };

/** Mocked GitHub: branches, commits and PRs in memory, with injectable failures. */
class FakeGitHub implements RepositoryProvider {
  readonly id = "github" as const;
  calls: Call[] = [];
  files: Record<string, string> = { ...BASE_FILES };
  branches = new Set(["main"]);
  commits: { branch: string; message: string; changes: FileChange[]; sha: string }[] = [];
  pulls: (ProviderPullRequest & { body: string })[] = [];
  failNext: Partial<
    Record<
      "createBranch" | "commitChanges" | "createPullRequest" | "getPullRequest" | "readFile",
      Error
    >
  > = {};

  private maybeFail(op: keyof FakeGitHub["failNext"]) {
    const error = this.failNext[op];
    if (error) {
      delete this.failNext[op];
      throw error;
    }
  }
  async readFile(_c: ProviderConnection, _r: RepoRef, path: string, ref: string) {
    this.calls.push({ op: "readFile", args: { path, ref } });
    this.maybeFail("readFile");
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
    this.calls.push({ op: "createBranch", args: input });
    this.maybeFail("createBranch");
    if (this.branches.has(input.name))
      throw new ProviderValidationError("Reference already exists");
    this.branches.add(input.name);
    return { name: input.name, commitSha: "ba5e000".padEnd(40, "0"), protected: false };
  }
  async commitChanges(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { branch: string; message: string; changes: FileChange[] },
  ) {
    this.calls.push({ op: "commitChanges", args: input });
    this.maybeFail("commitChanges");
    if (!this.branches.has(input.branch)) throw new ProviderValidationError("Branch not found");
    const sha = `c0ffee${this.commits.length}`.padEnd(40, "0");
    this.commits.push({ ...input, sha });
    return { commitSha: sha };
  }
  async createPullRequest(
    _c: ProviderConnection,
    _r: RepoRef,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ) {
    this.calls.push({ op: "createPullRequest", args: input });
    this.maybeFail("createPullRequest");
    const number = 40 + this.pulls.length + 1;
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
      body: input.body,
    };
    this.pulls.push(pr);
    return pr;
  }
  async getPullRequest(_c: ProviderConnection, _r: RepoRef, number: number) {
    this.calls.push({ op: "getPullRequest", args: { number } });
    this.maybeFail("getPullRequest");
    const pr = this.pulls.find((p) => p.number === number);
    if (!pr) throw new ProviderError("Not found", 404);
    return pr;
  }
  setState(number: number, state: PullRequestState) {
    this.pulls.find((p) => p.number === number)!.state = state;
  }
  ops() {
    return this.calls.map((c) => c.op);
  }
  // Unused by the workflow.
  getInstallation = vi.fn(async () => ({ installationId: "42", accountLogin: "acme", accountType: "Organization" as const, repositorySelection: "selected" as const, suspended: false }));
  listRepositories = vi.fn();
  getRepository = vi.fn();
  listBranches = vi.fn();
  detectLanguages = vi.fn();
  listFiles = vi.fn();
}

let store: MemoryDataStore;
let files: MemoryFileStore;
let github: FakeGitHub;
let services: ReturnType<typeof createDomainServices>;
let repositoryId: string;

const expectCode = (p: Promise<unknown>, codeName: string) =>
  expect(p).rejects.toMatchObject({ code: codeName });
const findingId = () =>
  findingIdFor("fully_rolled_out", flagIdForKey("new_checkout"), repositoryId, "main");
const prDoc = async (id: string) => (await services.repos.pullRequests.get(ORG, id))!.data;
const auditActions = async () =>
  (await store.query(orgCollection(ORG, "auditLogs"))).map((a) => a.data.action);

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

function draft(overrides: Partial<FindingDraft> = {}): FindingDraft {
  return {
    flagKey: "new_checkout",
    repositoryId,
    branch: "main",
    scanId: "scan-1",
    type: "fully_rolled_out",
    classification: "review_required",
    risk: "low",
    score: 82,
    explanation:
      "Served ON for 100% of production evaluations for 60 days. Ping @octocat if unsure.",
    healthClassification: "abandoned",
    confidence: 0.9,
    reasonCodes: ["PERMANENTLY_ENABLED", "INACTIVE"],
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
    ...overrides,
  };
}

/** Finding → cleanup approved → patch generated → diff approved (steps 1–4). */
async function approvedPatch(): Promise<string> {
  await services.findings.act(actors.maintainer, ORG, findingId(), { action: "approve_cleanup" });
  const { patchId, status } = await services.patches.generate(actors.maintainer, ORG, {
    findingId: findingId(),
  });
  expect(status).toBe("ready");
  await services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true });
  return patchId;
}

const approval = (patchId: string, extra: Record<string, unknown> = {}) => ({
  patchId,
  approve: true,
  confirmFlagKey: "new_checkout",
  ...extra,
});

beforeEach(async () => {
  store = new MemoryDataStore(() => NOW);
  files = new MemoryFileStore();
  github = new FakeGitHub();
  const sources: ScanSourceFactory = {
    // Reading at the pinned commit returns that commit's files, like GitHub; the branch reads the current ones.
    open: async (_org, _repo, ref) => new InMemoryRepositorySource(ref === PINNED_COMMIT ? BASE_FILES : github.files, PINNED_COMMIT),
  };
  const gateway: GitProviderGateway = {
    forRepository: async () => ({
      provider: github,
      connection: { provider: "github", installationId: "42" },
      repo: { owner: "acme", name: "web" },
    }),
  };
  services = createDomainServices(store, files, () => NOW, undefined, sources, gateway, APP_URL);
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

// ================================================================ approval gate

describe("explicit approval gate", () => {
  it("never contacts GitHub or stores a PR without explicit approval", async () => {
    const patchId = await approvedPatch();
    github.calls = [];
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, { patchId }),
      "invalid-argument",
    );
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, {
        patchId,
        approve: false,
        confirmFlagKey: "new_checkout",
      }),
      "invalid-argument",
    );
    await expectCode(
      services.pullRequests.create(
        actors.maintainer,
        ORG,
        approval(patchId, { confirmFlagKey: "new-checkout" }),
      ),
      "invalid-argument",
    );
    await expectCode(
      services.pullRequests.create(actors.viewer, ORG, approval(patchId)),
      "permission-denied",
    );
    await expectCode(
      services.pullRequests.create(actors.outsider, ORG, approval(patchId)),
      "permission-denied",
    );
    expect(github.calls).toEqual([]);
    expect(await store.query(orgCollection(ORG, "pullRequests"))).toEqual([]);
  });

  it("requires the diff to be approved and the cleanup still approved", async () => {
    await services.findings.act(actors.maintainer, ORG, findingId(), { action: "approve_cleanup" });
    const { patchId } = await services.patches.generate(actors.maintainer, ORG, {
      findingId: findingId(),
    });
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, approval(patchId)),
      "conflict",
    ); // ready, not approved

    await services.patches.approve(actors.maintainer2, ORG, patchId, { reviewedDiff: true });
    await services.findings.act(actors.maintainer, ORG, findingId(), {
      action: "reject_cleanup",
      reason: "Changed our minds",
    });
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, approval(patchId)),
      "conflict",
    );
    expect(github.calls.filter((c) => c.op !== "readFile")).toEqual([]);
  });

  it("refuses when the analysis changed or the stored diff was tampered with", async () => {
    const patchId = await approvedPatch();
    // A tampered fingerprint: the change rebuilt from the pinned commit no longer matches it.
    const ref = services.repos.patches.ref(ORG, patchId).path;
    const original = store.docs.get(ref)!;
    store.docs.set(ref, { ...original, artifact: { path: "", sha256: "0".repeat(64), size: 1 } });
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, approval(patchId)),
      "conflict",
    );
    store.docs.set(ref, original);

    const second = await (async () => {
      await services.findings.recordDrafts(ORG, [draft({ scanId: "scan-2" })]);
      return patchId;
    })();
    await expectCode(
      services.pullRequests.create(actors.maintainer, ORG, approval(second)),
      "conflict",
    );
    expect(github.ops()).not.toContain("createBranch");
  });
});

// ================================================================ creation

describe("pull request creation", () => {
  it("creates the branch, commits the approved diff, opens the PR and stores its metadata", async () => {
    const patchId = await approvedPatch();
    const result = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    const id = pullRequestIdForPatch(patchId);
    expect(result).toEqual({
      pullRequestId: id,
      status: "open",
      externalUrl: "https://github.com/acme/web/pull/41",
      created: true,
      error: null,
    });

    expect(github.ops()).toEqual([
      "readFile",
      "createBranch",
      "commitChanges",
      "createPullRequest",
    ]);
    const branch = cleanupBranchName("new_checkout", patchId);
    expect(github.calls[1]!.args).toEqual({ name: branch, fromBranch: "main" });
    expect(github.commits).toHaveLength(1);
    expect(github.commits[0]).toMatchObject({
      branch,
      changes: [{ path: "src/checkout.ts", content: EXPECTED_CHECKOUT }],
    });
    expect(github.commits[0]!.message).toMatch(
      /^chore\(flags\): remove stale feature flag new_checkout/,
    );
    expect(github.pulls[0]).toMatchObject({
      headBranch: branch,
      baseBranch: "main",
      title: pullRequestTitle("new_checkout"),
      draft: false,
    });

    const pr = await prDoc(id);
    expect(pr).toMatchObject({
      repositoryId,
      repositoryFullName: "acme/web",
      baseBranch: "main",
      headBranch: branch,
      baseCommitSha: "ba5e000".padEnd(40, "0"),
      headCommitSha: github.commits[0]!.sha,
      externalNumber: 41,
      externalUrl: "https://github.com/acme/web/pull/41",
      status: "open",
      requestedBy: "maint",
      approvedBy: "maint",
      approvedAt: NOW,
      filesChanged: ["src/checkout.ts"],
      branchCreated: true,
      attempts: 1,
      error: null,
      findingId: findingId(),
      patchId,
    });
    expect(pr.createdAt).toEqual(NOW);
    expect(pr.updatedAt).toEqual(NOW);
    expect(await auditActions()).toEqual(
      expect.arrayContaining(["pull_request.approved", "pull_request.opened"]),
    );
  });

  it("writes a PR body with every required section and the finding link", async () => {
    const patchId = await approvedPatch();
    await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    const body = github.pulls[0]!.body;
    for (const heading of [
      "## Summary",
      "## Removed flag",
      "## Files changed",
      "## Evidence",
      "## Risk assessment",
      "## Validation results",
      "## Rollback guidance",
      "## Finding",
    ]) {
      expect(body).toContain(heading);
    }
    expect(body).toContain("`new_checkout`");
    expect(body).toMatch(
      /- `src\/checkout\.ts`: \+\d+ −\d+, 1 transformation\(s\); removed unused imports `(isEnabled|oldCheckout)`, `(isEnabled|oldCheckout)`/,
    );
    expect(body).toContain("5,000 evaluations in the last 60 days");
    expect(body).toContain("Risk: **low**; analysis confidence: **90%**");
    expect(body).toMatch(/All \d+ automated checks passed/);
    expect(body).toContain("git revert -m 1 <merge-sha>");
    expect(body).toContain(`${APP_URL}/findings/${findingId()}`);
    expect(body).not.toMatch(/@octocat/); // mentions are neutralised
    expect((await prDoc(pullRequestIdForPatch(patchId))).description).toBe(body);
  });

  it("opens drafts on request", async () => {
    const patchId = await approvedPatch();
    await services.pullRequests.create(actors.maintainer, ORG, approval(patchId, { draft: true }));
    expect(github.pulls[0]!.draft).toBe(true);
  });

  it("is idempotent: repeating the approval doesn't open a second PR", async () => {
    const patchId = await approvedPatch();
    await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    const again = await services.pullRequests.create(actors.maintainer2, ORG, approval(patchId));
    expect(again).toMatchObject({ status: "open", created: false });
    expect(github.pulls).toHaveLength(1);
    expect(github.commits).toHaveLength(1);
  });

  it("commits nothing when a file changed on the base branch after the diff was approved", async () => {
    const patchId = await approvedPatch();
    github.files["src/checkout.ts"] = BASE_FILES["src/checkout.ts"] + "// someone else's change\n";
    const result = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(result).toMatchObject({ status: "failed", error: { code: "BASE_CHANGED" } });
    expect(github.ops()).toEqual(["readFile"]);
    expect(github.commits).toEqual([]);
    await expectCode(
      services.pullRequests.retry(actors.maintainer, ORG, result.pullRequestId),
      "conflict",
    );
  });

  it("records failures and resumes a retry from the failed step", async () => {
    const patchId = await approvedPatch();
    github.failNext.commitChanges = new ProviderError("GitHub is having trouble (502).", 502);
    const failed = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(failed).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_502", message: "GitHub is having trouble (502)." },
    });
    expect(await prDoc(failed.pullRequestId)).toMatchObject({
      status: "failed",
      branchCreated: true,
      headCommitSha: null,
      externalNumber: null,
    });

    github.calls = [];
    const retried = await services.pullRequests.retry(actors.maintainer, ORG, failed.pullRequestId);
    expect(retried.status).toBe("open");
    expect(github.ops()).toEqual(["readFile", "commitChanges", "createPullRequest"]); // branch not re-created
    expect(await prDoc(failed.pullRequestId)).toMatchObject({
      status: "open",
      attempts: 2,
      error: null,
    });
    expect(await auditActions()).toEqual(
      expect.arrayContaining([
        "pull_request.failed",
        "pull_request.retried",
        "pull_request.opened",
      ]),
    );
  });

  it("tolerates a branch that an interrupted attempt already created", async () => {
    const patchId = await approvedPatch();
    github.branches.add(cleanupBranchName("new_checkout", patchId));
    expect(
      (await services.pullRequests.create(actors.maintainer, ORG, approval(patchId))).status,
    ).toBe("open");
  });

  it("does not re-commit when only opening the PR failed", async () => {
    const patchId = await approvedPatch();
    github.failNext.createPullRequest = new ProviderError("Validation failed", 422);
    const failed = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(failed.status).toBe("failed");
    github.calls = [];
    await services.pullRequests.retry(actors.maintainer, ORG, failed.pullRequestId);
    expect(github.ops()).toEqual(["createPullRequest"]);
    expect(github.commits).toHaveLength(1);
  });

  it("re-runs a failed creation through the approval path, and limits attempts", async () => {
    const patchId = await approvedPatch();
    github.failNext.createBranch = new ProviderError("Server error", 500);
    const failed = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(failed.status).toBe("failed");
    // Approving again on a failed PR resumes it.
    expect(
      (await services.pullRequests.create(actors.maintainer, ORG, approval(patchId))).status,
    ).toBe("open");

    const other = await services.repos.pullRequests.get(ORG, failed.pullRequestId);
    await store.runTransaction(async (tx) =>
      tx.update(services.repos.pullRequests.ref(ORG, other!.id), {
        status: "failed",
        attempts: 5,
        error: { code: "PROVIDER_500", message: "x" },
      } as never),
    );
    await expectCode(
      services.pullRequests.retry(actors.maintainer, ORG, failed.pullRequestId),
      "conflict",
    );
    await expectCode(
      services.pullRequests.retry(actors.viewer, ORG, failed.pullRequestId),
      "permission-denied",
    );
  });

  it("hides unexpected errors behind a generic message", async () => {
    const patchId = await approvedPatch();
    github.failNext.createBranch = new Error("token ghs_secret leaked in stack");
    const failed = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(failed.error).toEqual({
      code: "INTERNAL",
      message: "An unexpected error occurred while talking to the Git provider.",
    });
  });

  it("fails clearly without a configured Git provider", async () => {
    const noGateway = createDomainServices(store, files, () => NOW, undefined, {
      // Reading at the pinned commit returns that commit's files, like GitHub; the branch reads the current ones.
    open: async (_org, _repo, ref) => new InMemoryRepositorySource(ref === PINNED_COMMIT ? BASE_FILES : github.files, PINNED_COMMIT),
    });
    const patchId = await approvedPatch();
    await expectCode(
      noGateway.pullRequests.create(actors.maintainer, ORG, approval(patchId)),
      "unavailable",
    );
  });
});

// ================================================================ status sync

describe("status synchronisation", () => {
  async function openPr() {
    const patchId = await approvedPatch();
    const { pullRequestId } = await services.pullRequests.create(
      actors.maintainer,
      ORG,
      approval(patchId),
    );
    return pullRequestId;
  }

  it("marks merged PRs and resolves the finding", async () => {
    const id = await openPr();
    github.setState(41, "merged");
    expect(await services.pullRequests.sync(actors.maintainer, ORG, id)).toEqual({
      status: "merged",
      changed: true,
    });
    expect(await prDoc(id)).toMatchObject({ status: "merged", mergedAt: NOW, lastSyncedAt: NOW });
    expect((await services.repos.findings.get(ORG, findingId()))!.data).toMatchObject({
      status: "resolved",
      statusChangedBy: "maint",
      statusReason: "Cleaned up by pull request #41.",
    });
    expect(await auditActions()).toEqual(
      expect.arrayContaining(["pull_request.status_changed", "finding.resolved"]),
    );
    // Merged is final.
    github.setState(41, "closed");
    expect(await services.pullRequests.sync(actors.maintainer, ORG, id)).toEqual({
      status: "merged",
      changed: false,
    });
  });

  it("tracks closed and reopened PRs", async () => {
    const id = await openPr();
    github.setState(41, "closed");
    expect((await services.pullRequests.sync(actors.maintainer, ORG, id)).status).toBe("closed");
    expect(await prDoc(id)).toMatchObject({ closedAt: NOW });
    expect((await services.repos.findings.get(ORG, findingId()))!.data.status).toBe("approved");
    github.setState(41, "open");
    expect((await services.pullRequests.sync(actors.maintainer, ORG, id)).status).toBe("open");
    expect(await services.pullRequests.sync(actors.maintainer, ORG, id)).toEqual({
      status: "open",
      changed: false,
    });
  });

  it("syncs stale open PRs in the background and skips errors", async () => {
    const id = await openPr();
    expect(await services.pullRequests.syncStale(ORG, { maxAgeMs: 60_000 })).toEqual({
      synced: 0,
      failed: 0,
    }); // just synced at creation
    github.setState(41, "merged");
    expect(await services.pullRequests.syncStale(ORG, { maxAgeMs: 0 })).toEqual({
      synced: 1,
      failed: 0,
    });
    expect((await prDoc(id)).status).toBe("merged");
    expect(
      (await store.query(orgCollection(ORG, "auditLogs"))).find(
        (a) => a.data.action === "pull_request.status_changed",
      )!.data.actorUserId,
    ).toBe("system:pr-sync");
  });

  it("reports provider errors and restricts manual sync to maintainers", async () => {
    const id = await openPr();
    github.failNext.getPullRequest = new ProviderError("Rate limit reached.", 429);
    await expectCode(services.pullRequests.sync(actors.maintainer, ORG, id), "unavailable");
    await expectCode(services.pullRequests.sync(actors.viewer, ORG, id), "permission-denied");
    await expectCode(services.pullRequests.sync(actors.outsider, ORG, id), "permission-denied");
  });
});

// ================================================================ PR content

describe("PR content", () => {
  it("neutralises Markdown, mentions and code-span breakouts in repository-controlled text", () => {
    expect(code("a`b\nc")).toBe("`aˋb c`");
    expect(plain("**bold** <img src=x> @team [link](u) # h")).toBe(
      "\\*\\*bold\\*\\* img src=x @​team \\[link\\](u) \\# h",
    );
  });

  it("builds safe titles and branch names", () => {
    expect(pullRequestTitle("checkout.v2")).toBe(
      "chore(flags): remove stale feature flag checkout.v2",
    );
    expect(pullRequestTitle("x".repeat(200)).length).toBeLessThanOrEqual(200);
    expect(cleanupBranchName("Checkout/V2:new", "AbC-123456789")).toBe(
      "ffm/cleanup-checkout-v2-new-abc12345",
    );
    expect(cleanupBranchName("___", "id1")).toBe("ffm/cleanup-flag-id1");
  });

  it("reports failed validation checks and works without an app URL", () => {
    const body = pullRequestBody({
      finding: {
        flagKey: "k",
        healthClassification: "abandoned",
        classificationOverride: null,
        score: 70,
        confidence: 0.85,
        risk: "medium",
        reasonCodes: [],
        explanation: "x",
        usageSummary: null,
        permanentState: "disabled",
        referenceCount: 1,
        sourceReferences: [],
        safetyBlockers: ["RISK_NOT_LOW"],
        automaticCleanupSafe: false,
        lastUsageDate: null,
      },
      patch: {
        keptValue: false,
        files: [],
        summary: {
          filesChanged: 0,
          filesSkipped: 0,
          additions: 0,
          deletions: 0,
          transformations: 0,
        },
        validation: {
          passed: false,
          skipped: [],
          checks: [{ code: "SYNTAX_VALID", path: "a.ts", passed: false, message: "Broken" }],
        },
        approvedBy: "u",
      },
      repositoryFullName: "acme/web",
      baseBranch: "main",
      findingUrl: null,
      findingId: "f1",
      approvedBy: "u",
    });
    expect(body).toContain("**1 of 1 checks failed.**");
    expect(body).toContain("disabled (OFF)");
    expect(body).toContain("Usage: no usage data.");
    expect(body).toContain("Finding `f1` in Feature Flag Manager.");
    expect(body).toContain("not all passed (Risk level is above low)");
  });
});

// ================================================================ real GitHub provider over a mocked HTTP API

describe("GitHub REST integration (mocked HTTP)", () => {
  it("creates the branch, commit and pull request through the GitHub API", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const branchName = () => cleanupBranchName("new_checkout", patchId);
    let patchId = "";
    const gh = mockGitHub({
      "POST /app/installations/42/access_tokens": {
        status: 201,
        body: { token: "ghs_test", expires_at: "2026-09-01T13:00:00Z" },
      },
      // Write access is verified before anything is created.
      "GET /app/installations/42": {
        body: { id: 42, account: { login: "acme", type: "Organization" }, repository_selection: "selected", suspended_at: null, permissions: { contents: "write", pull_requests: "write" } },
      },
      // No pull request is open for the cleanup branch yet.
      "GET /repos/acme/web/pulls": { body: [] },
      "GET /repos/acme/web/contents/src/checkout.ts": {
        body: {
          type: "file",
          path: "src/checkout.ts",
          sha: "blob1",
          size: BASE_FILES["src/checkout.ts"]!.length,
          encoding: "base64",
          content: Buffer.from(BASE_FILES["src/checkout.ts"]!).toString("base64"),
        },
      },
      "GET /repos/acme/web/git/ref/heads/main": { body: { object: { sha: "ba5e5a1000000000000000000000000000000000" } } },
      "POST /repos/acme/web/git/refs": { status: 201, body: {} },
      "GET /repos/acme/web/git/commits/ba5e5a1000000000000000000000000000000000": {
        body: { sha: "ba5e5a1000000000000000000000000000000000", tree: { sha: "basetree" } },
      },
      "POST /repos/acme/web/git/trees": { status: 201, body: { sha: "newtree" } },
      "POST /repos/acme/web/git/commits": { status: 201, body: { sha: "abc1234def5678" } },
      "POST /repos/acme/web/pulls": () => ({
        status: 201,
        body: {
          number: 7,
          html_url: "https://github.com/acme/web/pull/7",
          state: "open",
          merged_at: null,
          draft: false,
          title: "t",
          head: { ref: branchName() },
          base: { ref: "main" },
          updated_at: null,
        },
      }),
      "GET /repos/acme/web/pulls/7": {
        body: {
          number: 7,
          html_url: "https://github.com/acme/web/pull/7",
          state: "closed",
          merged_at: "2026-09-02T00:00:00Z",
          title: "t",
          head: { ref: "h" },
          base: { ref: "main" },
          updated_at: null,
        },
      },
    });
    // Refs for the new branch (encoded path) answer for both the GET and PATCH.
    const routes = gh.fetchImpl;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/git/ref/heads/ffm") || url.includes("/git/refs/heads/ffm")) {
        return new Response(
          JSON.stringify((init?.method ?? "GET") === "GET" ? { object: { sha: "ba5e5a1000000000000000000000000000000000" } } : {}),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return routes(input, init);
    }) as typeof fetch;
    const auth = new GitHubAppAuth({
      appId: "1234",
      privateKey,
      apiUrl: "https://api.github.com",
      fetchImpl,
      now: () => NOW,
    });
    const provider = new GitHubRepositoryProvider({
      apiUrl: "https://api.github.com",
      auth,
      fetchImpl,
      sleep: async () => undefined,
    });
    const gateway: GitProviderGateway = {
      forRepository: async () => ({
        provider,
        connection: { provider: "github", installationId: "42" },
        repo: { owner: "acme", name: "web" },
      }),
    };
    services = createDomainServices(
      store,
      files,
      () => NOW,
      undefined,
      { open: async () => new InMemoryRepositorySource(BASE_FILES, PINNED_COMMIT) },
      gateway,
      APP_URL,
    );

    patchId = await approvedPatch();
    const result = await services.pullRequests.create(actors.maintainer, ORG, approval(patchId));
    expect(result).toMatchObject({
      status: "open",
      externalUrl: "https://github.com/acme/web/pull/7",
    });

    expect(gh.callsTo("POST /repos/acme/web/git/refs")[0]!.body).toEqual({
      ref: `refs/heads/${branchName()}`,
      sha: "ba5e5a1000000000000000000000000000000000",
    });
    const tree = gh.callsTo("POST /repos/acme/web/git/trees")[0]!.body as {
      base_tree: string;
      tree: { path: string; content: string }[];
    };
    expect(tree.base_tree).toBe("basetree");
    expect(tree.tree).toEqual([
      expect.objectContaining({ path: "src/checkout.ts", content: EXPECTED_CHECKOUT }),
    ]);
    const pull = gh.callsTo("POST /repos/acme/web/pulls")[0]!;
    expect(pull.body).toMatchObject({
      head: branchName(),
      base: "main",
      title: pullRequestTitle("new_checkout"),
    });
    expect(pull.headers.authorization).toBe("Bearer ghs_test");
    expect(gh.callsTo("GET /app/installations/42")).toHaveLength(1);
    expect(gh.callsTo("GET /repos/acme/web/pulls")[0]!.query.get("head")).toBe(`acme:${branchName()}`);
    expect(await prDoc(result.pullRequestId)).toMatchObject({
      headCommitSha: "abc1234def5678",
      externalNumber: 7,
    });

    expect(await services.pullRequests.sync(actors.maintainer, ORG, result.pullRequestId)).toEqual({
      status: "merged",
      changed: true,
    });
  });
});
