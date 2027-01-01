import { createHash } from "node:crypto";
import { legacyDemoRepositoryIds } from "@/domain/legacy/demo-records";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore, type Snapshot, type Transaction } from "@/domain/data/store";
import {
  ProviderAuthError,
  ProviderError,
  ProviderNotFoundError,
  ProviderPermissionError,
  ProviderRateLimitError,
  ProviderValidationError,
  type ProviderConnection,
  type ProviderPullRequest,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import {
  PATCH_TRANSITIONS,
  PULL_REQUEST_TRANSITIONS,
  acceptPullRequestInputSchema,
  createPullRequestInputSchema,
  declinePullRequestInputSchema,
  type Patch,
  type PullRequest,
  type PullRequestStatus,
  type Repository,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import {
  cleanupBranchName,
  isCleanupBranch,
  codeCleanupBody,
  codeCleanupBranchName,
  codeCleanupCommitMessage,
  codeCleanupTitle,
  commitMessage,
  committedChangesSection,
  pullRequestBody,
  pullRequestTitle,
  withCommittedChanges,
} from "@/domain/pull-requests/body";
import { assessMerge, chooseMergeMethod, type MergeBlocker } from "@/domain/pull-requests/merge-policy";
import { SettingsRepository } from "@/domain/data/repositories/settings";
import type { MergeMethod, ProviderChangedFile, ProviderCommitChecks } from "@/domain/integrations/repository-provider";
import { CODE_FINDING_KIND_LABELS } from "@/domain/models/code-finding";
import { assertTransition, authorize, notFound, parseInput, type Actor } from "@/domain/services/access";
import type { PatchArtifact, PatchService } from "@/domain/services/patch-service";

/** Resolves the provider client for a connected repository (server-side credentials). */
export interface GitProviderGateway {
  /** False when this gateway can't handle the repository (e.g. no provider configured). */
  supports?(repository: Snapshot<Repository>): boolean;
  forRepository(organizationId: string, repository: Snapshot<Repository>): Promise<{ provider: RepositoryProvider; connection: ProviderConnection; repo: RepoRef }>;
}

export interface PullRequestServiceOptions {
  /** Public app URL for links in PR bodies (e.g. https://flags.example.com). */
  appUrl?: string | null;
  now?: () => Date;
  /** Retry budget for failed creations. */
  maxAttempts?: number;
}

const SYSTEM_SYNC = "system:pr-sync";

/**
 * What `create` requires as typed confirmation: the flag key for flag cleanups;
 * for code cleanups (accepted through CodeCleanupService after an explicit
 * review), the patch id the person accepted.
 */
export function confirmationTextFor(patchId: string, patch: Pick<Patch, "kind" | "flagKey">): string {
  return patch.kind === "code" ? patchId : (patch.flagKey ?? "");
}

/** Code cleanups are pinned to the analysed commit; flag cleanups re-verify file contents instead. */
function pinnedCommitFor(patch: Pick<Patch, "kind" | "baseCommitSha">): string | null {
  return patch.kind === "code" ? patch.baseCommitSha : null;
}

export interface AcceptResult {
  status: PullRequestStatus;
  merged: boolean;
  mergeCommitSha: string | null;
  alreadyMerged: boolean;
}

export interface DeclineResult {
  status: PullRequestStatus;
  closedOnGitHub: boolean;
  alreadyDeclined: boolean;
}

/** Provider failures during accept/decline as actionable, secret-free errors. */
function toDecisionError(error: unknown, doing: string): ServiceError {
  if (error instanceof ServiceError) return error;
  if (error instanceof ProviderRateLimitError) return new ServiceError("unavailable", `GitHub's rate limit was reached while trying to ${doing}. Try again later.`);
  if (error instanceof ProviderAuthError) return new ServiceError("unavailable", "GitHub access was revoked or expired. An admin needs to reconnect GitHub.");
  if (error instanceof ProviderPermissionError) {
    return new ServiceError("permission-denied", `The GitHub App isn't allowed to ${doing} (it needs Contents and Pull requests: read and write). ${error.message}`.trim());
  }
  if (error instanceof ProviderNotFoundError) return new ServiceError("not-found", "The pull request or repository wasn't found on GitHub.");
  if (error instanceof ProviderValidationError) return new ServiceError("conflict", `${error.message} The pull request stays open.`);
  if (error instanceof ProviderError && error.status === 405) return new ServiceError("conflict", `GitHub refused to ${doing}: ${error.message.replace(/^GitHub: /, "")}. The pull request stays open.`);
  if (error instanceof ProviderError) return new ServiceError("unavailable", `GitHub couldn't ${doing} right now. Try again shortly.`);
  return new ServiceError("unavailable", `Couldn't ${doing}. Try again shortly.`);
}
/** Check runs kept on a pull request record (the totals still count every run). */
const MAX_STORED_CHECK_RUNS = 20;

/** Checks as stored and shown (the per-name map is only for policy evaluation). Failing and pending runs are kept first. */
function withoutByName(checks: ProviderCommitChecks): Omit<ProviderCommitChecks, "byName"> {
  const order = { failed: 0, pending: 1, passed: 2, skipped: 3 } as const;
  const runs = [...checks.runs].sort((a, b) => order[a.status] - order[b.status]).slice(0, MAX_STORED_CHECK_RUNS);
  return { state: checks.state, total: checks.total, passed: checks.passed, failed: checks.failed, pending: checks.pending, runs };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Deterministic: one PR per approved patch (double clicks and retries can't open two). */
export const pullRequestIdForPatch = (patchId: string) => `pr-${patchId}`.slice(0, 128);

type Step = "verify_access" | "verify_base" | "create_branch" | "commit" | "verify_commit" | "open_pull_request";

/** A merge request still "in flight" blocks another attempt for this long (double clicks, retries). */
const MERGE_LOCK_MS = 2 * 60 * 1000;

/** What the pull-request page shows before a merge: GitHub's current state and the policy's verdict. */
export interface MergeReadinessView {
  remoteState: "open" | "closed" | "merged";
  ready: boolean;
  blockers: MergeBlocker[];
  noChecks: boolean;
  requiresNoChecksAck: boolean;
  checks: Omit<ProviderCommitChecks, "byName"> | null;
  mergeable: boolean | null;
  mergeableState: string | null;
  headSha: string | null;
  /** Where the target branch points now (code cleanups). */
  targetHead: string | null;
  method: MergeMethod | null;
  allowedMethods: MergeMethod[] | null;
  /** The pull request's diff as GitHub computes it (analysed commit … head). */
  files: ProviderChangedFile[];
  additions: number;
  deletions: number;
  mergeCommitSha: string | null;
}

class StepError extends Error {
  constructor(
    readonly step: Step,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

function toStepError(step: Step, error: unknown): StepError {
  if (error instanceof StepError) return error;
  if (error instanceof ProviderError) {
    // Provider error messages are written by our clients and contain no secrets.
    const retryable = error.status === null || error.status === 429 || error.status >= 500;
    return new StepError(step, `PROVIDER_${error.status ?? "ERROR"}`, error.message.slice(0, 500), retryable);
  }
  return new StepError(step, "INTERNAL", "An unexpected error occurred while talking to the Git provider.", true);
}

/**
 * Before committing to a cleanup branch: has an earlier attempt already committed?
 * (GitHub applied the commit, but the response or the save of its SHA was lost.)
 *  - branch still at its starting commit → null (commit now);
 *  - every approved file already has its approved content at the branch head → that commit;
 *  - anything else → the branch holds commits that aren't the approved change: refuse,
 *    never commit on top (the pull request would carry unreviewed changes).
 * Providers without resolveCommit keep the previous behaviour (always commit).
 */
async function existingCleanupCommit(
  provider: RepositoryProvider,
  connection: ProviderConnection,
  repo: RepoRef,
  branch: string,
  startCommit: string | null,
  artifact: PatchArtifact,
): Promise<string | null> {
  if (!provider.resolveCommit) return null;
  const head = await provider.resolveCommit(connection, repo, branch);
  if (startCommit && head === startCommit) return null;
  const applied = await Promise.all(
    artifact.files.map(async (f) => {
      const current = await provider.readFile(connection, repo, f.path, head);
      return f.updated === null ? current === null : current?.content === f.updated;
    }),
  );
  // Unknown starting commit and nothing applied: the branch is where createBranch left it.
  if (!startCommit && !applied.some(Boolean)) return null;
  if (applied.every(Boolean)) {
    // The branch must differ from its start in exactly the approved files (nothing pushed on top).
    if (!startCommit || !provider.compareCommits) return head;
    const diff = await provider.compareCommits(connection, repo, startCommit, head);
    const approved = new Set(artifact.files.map((f) => f.path));
    if (diff.files.length === approved.size && diff.files.every((f) => approved.has(f.path))) return head;
  }
  throw new StepError(
    "commit",
    "BRANCH_DIVERGED",
    `The cleanup branch ${branch} has commits that aren't the approved changes. Nothing was committed and no pull request was opened. Review the branch on GitHub, then generate and approve a new patch.`,
    false,
  );
}

export interface CreatePullRequestResult {
  pullRequestId: string;
  status: PullRequestStatus;
  externalUrl: string | null;
  created: boolean;
  error: { code: string; message: string } | null;
}

/**
 * Approved cleanup → pull request. Nothing here runs without a person's
 * explicit approval: `create` requires an approved patch (reviewed diff), an
 * approved cleanup decision, an intact artifact, the explicit `approve: true`
 * flag and the typed flag key. Each provider step is recorded so a failed
 * attempt resumes where it stopped instead of repeating work.
 */
export class PullRequestService {
  private readonly now: () => Date;
  private readonly maxAttempts: number;
  private readonly settings: SettingsRepository;

  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly patches: PatchService,
    private readonly gateway: GitProviderGateway | null,
    private readonly options: PullRequestServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxAttempts = options.maxAttempts ?? 5;
    this.settings = new SettingsRepository(store);
  }

  /** Checks shared by create and retry. Returns the verified artifact. */
  private async preconditions(organizationId: string, patchId: string): Promise<{ patch: Snapshot<Patch>; artifact: PatchArtifact; repository: Snapshot<Repository> }> {
    const patch = (await this.repos.patches.get(organizationId, patchId)) ?? notFound("Patch");
    if (patch.data.status === "stale") throw new ServiceError("conflict", "The repository changed after this cleanup was generated. Rescan and review a new proposal.");
    if (patch.data.status !== "approved") throw new ServiceError("conflict", "Approve the patch's diff before creating a pull request.");
    if (patch.data.kind === "code") {
      if (!patch.data.baseCommitSha) throw new ServiceError("conflict", "This cleanup has no recorded source commit. Rescan and review a new proposal.");
      const findings = await this.repos.codeFindings.getMany(organizationId, patch.data.codeFindingIds);
      for (const id of patch.data.codeFindingIds) {
        const f = findings.get(id);
        if (!f) notFound("Code finding");
        if (f.data.status !== "accepted") throw new ServiceError("conflict", "The cleanup is no longer accepted.");
        if (f.data.scanId !== patch.data.findingScanId) throw new ServiceError("conflict", "The code was re-analysed after this cleanup was generated. Review the new proposal.");
      }
    } else {
      const finding = (await this.repos.findings.get(organizationId, patch.data.findingId)) ?? notFound("Finding");
      if (finding.data.status !== "approved") throw new ServiceError("conflict", "The finding's cleanup is no longer approved.");
      if (finding.data.scanId !== patch.data.findingScanId) throw new ServiceError("conflict", "The flag was re-analysed after the patch was generated. Generate and approve a new patch.");
    }
    const repository = (await this.repos.repositories.get(organizationId, patch.data.repositoryId)) ?? notFound("Repository");
    if (repository.data.status !== "active") throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.gateway || (this.gateway.supports && !this.gateway.supports(repository))) {
      throw new ServiceError("unavailable", "The Git provider integration isn't configured on this server.");
    }
    const artifact = await this.patches.loadArtifact(organizationId, patch.id, patch.data);
    return { patch, artifact, repository };
  }

  async create(actor: Actor, organizationId: string, input: unknown): Promise<CreatePullRequestResult> {
    const data = parseInput(createPullRequestInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "pr.create");
    const pullRequestId = pullRequestIdForPatch(data.patchId);

    const existing = await this.repos.pullRequests.get(organizationId, pullRequestId);
    if (existing) {
      if (existing.data.status === "failed") return this.retry(actor, organizationId, pullRequestId);
      return { pullRequestId, status: existing.data.status, externalUrl: existing.data.externalUrl, created: false, error: existing.data.error };
    }

    const { patch, artifact, repository } = await this.preconditions(organizationId, data.patchId);
    if (data.confirmFlagKey !== confirmationTextFor(data.patchId, patch.data)) {
      throw new ServiceError("invalid-argument", patch.data.kind === "code" ? "Confirm the cleanup explicitly." : "Type the flag key exactly to confirm.");
    }
    const appUrl = this.options.appUrl ? this.options.appUrl.replace(/\/+$/, "") : null;
    let title: string;
    let description: string;
    if (patch.data.kind === "code") {
      const findings = await this.repos.codeFindings.getMany(organizationId, patch.data.codeFindingIds);
      title = codeCleanupTitle(patch.data.title ?? "remove unused code");
      description = codeCleanupBody({
        title: patch.data.title ?? "remove unused code",
        repositoryFullName: repository.data.fullName,
        baseBranch: patch.data.branch,
        baseCommitSha: patch.data.baseCommitSha!,
        findings: patch.data.codeFindingIds.map((id) => {
          const f = findings.get(id)!.data;
          return {
            id,
            kind: f.kind,
            kindLabel: CODE_FINDING_KIND_LABELS[f.kind],
            filePath: f.filePath,
            symbol: f.symbol,
            startLine: f.startLine,
            endLine: f.endLine,
            evidence: f.evidence,
            confidence: f.confidence,
            reasons: f.reasons,
            risks: f.risks,
            aiSummary: f.aiSummary?.status === "succeeded" ? f.aiSummary.summary : null,
          };
        }),
        deletions: patch.data.deletions,
        deletedFiles: patch.data.files.filter((f) => f.status === "deleted").map((f) => f.path),
        changedFiles: patch.data.files.filter((f) => f.status === "changed").map((f) => f.path),
        validation: patch.data.validation,
        findingUrl: (id) => (appUrl ? `${appUrl}/cleanup/${encodeURIComponent(id)}` : null),
        approvedBy: actor.uid,
        scanId: patch.data.findingScanId,
        reportUrl: appUrl && patch.data.findingScanId ? `${appUrl}/scans/${encodeURIComponent(patch.data.findingScanId)}` : null,
      });
    } else {
      const finding = (await this.repos.findings.get(organizationId, patch.data.findingId))!;
      title = pullRequestTitle(patch.data.flagKey!);
      description = pullRequestBody({
        finding: finding.data,
        patch: patch.data,
        repositoryFullName: repository.data.fullName,
        baseBranch: patch.data.branch,
        findingUrl: appUrl ? `${appUrl}/findings/${encodeURIComponent(patch.data.findingId)}` : null,
        findingId: patch.data.findingId,
        approvedBy: actor.uid,
      });
    }
    const doc: Record<keyof PullRequest, unknown> = {
      organizationId,
      kind: patch.data.kind,
      repositoryId: patch.data.repositoryId,
      repositoryFullName: repository.data.fullName,
      findingId: patch.data.findingId,
      patchId: data.patchId,
      flagId: patch.data.flagId,
      flagKey: patch.data.flagKey,
      codeFindingIds: patch.data.codeFindingIds,
      checks: null,
      title,
      description,
      baseBranch: patch.data.branch,
      headBranch: patch.data.kind === "code" ? codeCleanupBranchName(patch.data.findingScanId, data.patchId) : cleanupBranchName(patch.data.flagKey ?? "unused-code", data.patchId),
      branchCreated: false,
      baseCommitSha: null,
      headCommitSha: null,
      filesChanged: artifact.files.map((f) => f.path),
      status: "creating",
      requestedBy: actor.uid,
      approvedBy: actor.uid,
      approvedAt: serverTimestamp(),
      externalNumber: null,
      externalUrl: null,
      error: null,
      attempts: 1,
      mergedAt: null,
      closedAt: null,
      lastSyncedAt: null,
      artifactSha256: patch.data.artifact?.sha256 ?? null,
      remoteHeadSha: null,
      mergeableState: null,
      mergeCommitSha: null,
      decision: null,
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
      mergeError: null,
      scanId: patch.data.kind === "code" ? patch.data.findingScanId : null,
      committedFiles: [],
      linesAdded: null,
      linesDeleted: null,
      mergeStartedAt: null,
      mergedBy: null,
      mergeMethod: null,
      mergeReadiness: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "pr.create", tx);
      if (await this.repos.pullRequests.get(organizationId, pullRequestId, tx)) {
        throw new ServiceError("conflict", "A pull request for this patch is already being created.");
      }
      tx.create(this.repos.pullRequests.ref(organizationId, pullRequestId), doc as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.approved",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { patchId: data.patchId, kind: patch.data.kind, findingId: patch.data.findingId, flagKey: patch.data.flagKey, codeFindings: patch.data.codeFindingIds.length, artifactSha256: patch.data.artifact?.sha256 ?? null, draft: data.draft },
      });
    });
    return this.execute(actor, organizationId, pullRequestId, artifact, repository, data.draft, pinnedCommitFor(patch.data));
  }

  /** Resumes a failed creation. Requires the same approvals as creating. */
  async retry(actor: Actor, organizationId: string, pullRequestId: string): Promise<CreatePullRequestResult> {
    await authorize(this.repos.members, organizationId, actor, "pr.create");
    const pr = (await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request");
    if (pr.data.status !== "failed") throw new ServiceError("conflict", "Only failed pull requests can be retried.");
    if (pr.data.error?.code === "BASE_CHANGED") throw new ServiceError("conflict", "The files changed on the base branch. Generate and approve a new patch.");
    if (pr.data.attempts >= this.maxAttempts) throw new ServiceError("conflict", "This pull request failed too many times. Generate a new patch.");
    const { patch, artifact, repository } = await this.preconditions(organizationId, pr.data.patchId);

    await this.store.runTransaction(async (tx) => {
      const current = (await this.repos.pullRequests.get(organizationId, pullRequestId, tx)) ?? notFound("Pull request");
      assertTransition(PULL_REQUEST_TRANSITIONS, current.data.status, "creating", "pull request");
      tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), { status: "creating", error: null, attempts: current.data.attempts + 1, updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.retried",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { attempt: current.data.attempts + 1 },
      });
    });
    return this.execute(actor, organizationId, pullRequestId, artifact, repository, false, pinnedCommitFor(patch.data));
  }

  private async execute(
    actor: Actor,
    organizationId: string,
    pullRequestId: string,
    artifact: PatchArtifact,
    repository: Snapshot<Repository>,
    draft: boolean,
    /** Code cleanups: the analysed commit. The base branch must still point at it, and the cleanup branch starts from it. */
    pinnedCommit: string | null = null,
  ): Promise<CreatePullRequestResult> {
    const ref = this.repos.pullRequests.ref(organizationId, pullRequestId);
    const load = async () => ((await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request")).data;
    let step: Step = "verify_access";
    try {
      let pr = await load();
      // Cleanup is only ever committed to its own new branch, never to the base branch (or another existing one).
      if (!isCleanupBranch(pr.headBranch) || pr.headBranch === pr.baseBranch) {
        throw new StepError("verify_access", "UNSAFE_HEAD_BRANCH", `Refusing to commit to "${pr.headBranch.slice(0, 100)}": cleanup changes go only to a new scancodeflag/ or ffm/ cleanup branch, never to ${pr.baseBranch}.`, false);
      }
      const { provider, connection, repo } = await this.gateway!.forRepository(organizationId, repository);

      // The App installation must be active and allowed to write before anything is created.
      if (!pr.headCommitSha) {
        const installation = await provider.getInstallation(connection);
        if (installation.suspended) throw new StepError("verify_access", "INSTALLATION_SUSPENDED", "The GitHub App installation is suspended. Unsuspend it on GitHub, then retry.", false);
        const perms = installation.permissions;
        if (perms && (perms.contents !== "write" || perms.pull_requests !== "write")) {
          throw new StepError(
            "verify_access",
            "INSUFFICIENT_PERMISSIONS",
            "The GitHub App needs Contents: Read and write and Pull requests: Read and write to create the cleanup branch and pull request. Update the App's permissions, accept them on the installation, then retry.",
            false,
          );
        }
      }
      step = "verify_base";

      if (!pr.headCommitSha && pinnedCommit) {
        // Unused-code analysis is repository-wide: any change could make deleted code used again.
        if (!provider.resolveCommit) throw new StepError("verify_base", "UNSUPPORTED_PROVIDER", "This Git provider can't verify the source commit.", false);
        const head = await provider.resolveCommit(connection, repo, pr.baseBranch);
        if (head !== pinnedCommit) {
          throw new StepError(
            "verify_base",
            "BASE_CHANGED",
            `${pr.baseBranch} moved from ${pinnedCommit.slice(0, 7)} to ${head.slice(0, 7)} after the analysis. The proposal is stale: rescan and review a new proposal.`,
            false,
          );
        }
      } else if (!pr.headCommitSha) {
        // The reviewed diff must still apply: every file must be unchanged on the base branch.
        for (const file of artifact.files) {
          const current = await provider.readFile(connection, repo, file.path, pr.baseBranch);
          if (!current || current.content === null || sha256(current.content) !== file.originalSha256) {
            throw new StepError("verify_base", "BASE_CHANGED", `${file.path} changed on ${pr.baseBranch} after the patch was generated. Generate and approve a new patch.`, false);
          }
        }
      }

      step = "create_branch";
      if (!pr.branchCreated) {
        let baseCommitSha: string | null = null;
        try {
          baseCommitSha = (await provider.createBranch(connection, repo, { name: pr.headBranch, fromBranch: pr.baseBranch, ...(pinnedCommit ? { fromSha: pinnedCommit } : {}) })).commitSha;
        } catch (error) {
          // The branch name is unique to this patch: if it exists, an earlier attempt created it.
          if (!(error instanceof ProviderValidationError)) throw error;
        }
        await this.store.runTransaction(async (tx) => tx.update(ref, { branchCreated: true, baseCommitSha, updatedAt: serverTimestamp() }));
        pr = await load();
      }

      step = "commit";
      if (!pr.headCommitSha) {
        // A retry after GitHub applied the commit but its SHA wasn't saved reuses that commit.
        const existing = await existingCleanupCommit(provider, connection, repo, pr.headBranch, pr.baseCommitSha ?? pinnedCommit, artifact);
        const commitSha =
          existing ??
          (
            await provider.commitChanges(connection, repo, {
              branch: pr.headBranch,
              message: pr.kind === "code" ? codeCleanupCommitMessage(pr.title.replace(/^chore\(cleanup\): /, ""), pr.codeFindingIds) : commitMessage(pr.flagKey!, pr.findingId),
              changes: artifact.files.map((f) => ({ path: f.path, content: f.updated })),
            })
          ).commitSha;
        await this.store.runTransaction(async (tx) => {
          tx.update(ref, { headCommitSha: commitSha, updatedAt: serverTimestamp() });
          if (existing) {
            stageAuditLog(this.store, tx, {
              organizationId,
              action: "pull_request.commit_reused",
              actorUid: actor.uid,
              actorEmail: actor.email,
              target: { type: "pullRequest", id: pullRequestId },
              metadata: { headBranch: pr.headBranch, commitSha },
            });
          }
        });
        pr = await load();
      }

      // Code cleanups: read the committed diff back from GitHub. It must touch exactly the approved
      // files, and its real line counts go into the record and the pull request description.
      step = "verify_commit";
      if (pr.kind === "code" && pinnedCommit && pr.headCommitSha && pr.linesDeleted === null && provider.compareCommits) {
        const diff = await provider.compareCommits(connection, repo, pinnedCommit, pr.headCommitSha);
        const approved = new Set(artifact.files.map((f) => f.path));
        const committed = new Set(diff.files.map((f) => f.path));
        const unexpected = [...committed].filter((p) => !approved.has(p));
        if (unexpected.length || committed.size !== approved.size) {
          throw new StepError(
            "verify_commit",
            "COMMIT_MISMATCH",
            `The cleanup branch doesn't contain exactly the approved changes${unexpected.length ? ` (unexpected: ${unexpected.slice(0, 3).join(", ")})` : ""}. No pull request was opened.`,
            false,
          );
        }
        const files = diff.files.slice(0, 100).map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions }));
        const description = withCommittedChanges(pr.description, committedChangesSection({ commitSha: pr.headCommitSha, files, additions: diff.additions, deletions: diff.deletions }));
        await this.store.runTransaction(async (tx) =>
          tx.update(ref, { committedFiles: files, linesAdded: diff.additions, linesDeleted: diff.deletions, description, updatedAt: serverTimestamp() }),
        );
        pr = await load();
      }

      step = "open_pull_request";
      // A retry after a lost response reuses the pull request GitHub already opened for this branch.
      const existing = provider.findOpenPullRequest ? await provider.findOpenPullRequest(connection, repo, { head: pr.headBranch, base: pr.baseBranch }) : null;
      const opened = existing ?? (await provider.createPullRequest(connection, repo, { title: pr.title, body: pr.description, head: pr.headBranch, base: pr.baseBranch, draft }));
      await this.store.runTransaction(async (tx) => {
        tx.update(ref, { status: "open", externalNumber: opened.number, externalUrl: opened.url, error: null, lastSyncedAt: serverTimestamp(), updatedAt: serverTimestamp() });
        stageAuditLog(this.store, tx, {
          organizationId,
          action: "pull_request.opened",
          actorUid: actor.uid,
          actorEmail: actor.email,
          target: { type: "pullRequest", id: pullRequestId },
          metadata: { externalNumber: opened.number, externalUrl: opened.url, headBranch: pr.headBranch, commitSha: pr.headCommitSha, files: artifact.files.length },
        });
      });
      return { pullRequestId, status: "open", externalUrl: opened.url, created: true, error: null };
    } catch (raw) {
      const error = toStepError(step, raw);
      const info = { code: error.code, message: error.message };
      await this.store.runTransaction(async (tx) => {
        // Reads first (Firestore transactions), then writes.
        const stale = error.code === "BASE_CHANGED" ? await this.readStaleTargets(tx, organizationId, pullRequestId) : null;
        tx.update(ref, { status: "failed", error: info, updatedAt: serverTimestamp() });
        if (stale) this.writeStale(tx, organizationId, stale, actor);
        stageAuditLog(this.store, tx, {
          organizationId,
          action: "pull_request.failed",
          actorUid: actor.uid,
          actorEmail: actor.email,
          target: { type: "pullRequest", id: pullRequestId },
          metadata: { step: error.step, code: error.code, retryable: error.retryable },
        });
      });
      return { pullRequestId, status: "failed", externalUrl: null, created: false, error: info };
    }
  }

  /**
   * Applies GitHub's state (the source of truth) inside a transaction:
   * status, head and mergeability, merge commit; resolves the finding when a
   * merge is confirmed. Returns whether the status changed.
   */
  private async applyRemote(
    tx: Transaction,
    organizationId: string,
    pullRequestId: string,
    remote: ProviderPullRequest,
    actor: { uid: string; email: string | null },
  ): Promise<{ status: PullRequestStatus; changed: boolean }> {
    const current = (await this.repos.pullRequests.get(organizationId, pullRequestId, tx)) ?? notFound("Pull request");
    const from = current.data.status;
    const next: PullRequestStatus = remote.state === "merged" ? "merged" : remote.state === "closed" ? "closed" : "open";
    const ref = this.repos.pullRequests.ref(organizationId, pullRequestId);
    const observed = {
      remoteHeadSha: remote.headSha && /^[0-9a-f]{7,64}$/.test(remote.headSha) ? remote.headSha : current.data.remoteHeadSha,
      mergeableState: remote.mergeableState ? remote.mergeableState.slice(0, 40) : null,
      lastSyncedAt: serverTimestamp(),
    };
    if (from === next || !PULL_REQUEST_TRANSITIONS[from].includes(next)) {
      tx.update(ref, observed);
      return { status: from, changed: false };
    }
    const finding = next === "merged" && current.data.kind === "flag" ? await this.repos.findings.get(organizationId, current.data.findingId, tx) : null;
    const codeFindings = current.data.kind === "code" ? [...(await this.repos.codeFindings.getMany(organizationId, current.data.codeFindingIds, tx)).values()] : [];
    tx.update(ref, {
      ...observed,
      status: next,
      mergedAt: next === "merged" ? this.now() : undefined,
      closedAt: next === "closed" ? this.now() : undefined,
      mergeCommitSha: next === "merged" && remote.mergeCommitSha && /^[0-9a-f]{7,64}$/.test(remote.mergeCommitSha) ? remote.mergeCommitSha : undefined,
      mergeError: next === "merged" ? null : undefined,
      updatedAt: serverTimestamp(),
    });
    stageAuditLog(this.store, tx, {
      organizationId,
      action: "pull_request.status_changed",
      actorUid: actor.uid,
      actorEmail: actor.email,
      target: { type: "pullRequest", id: pullRequestId },
      metadata: { from, to: next, externalNumber: current.data.externalNumber },
    });
    for (const cf of codeFindings) {
      if (cf.data.status !== "accepted") continue;
      // Merged on GitHub: the code is gone. Closed without merging: back to review (nothing was deleted).
      tx.update(this.repos.codeFindings.ref(organizationId, cf.id), {
        status: next === "merged" ? "resolved" : "open",
        resolution: next === "merged" ? "merged" : null,
        statusChangedBy: actor.uid,
        statusChangedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: next === "merged" ? "code_finding.resolved" : "code_finding.reopened",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "codeFinding", id: cf.id },
        metadata: { pullRequestId, externalNumber: current.data.externalNumber, mergeCommitSha: next === "merged" ? (remote.mergeCommitSha ?? null) : null },
      });
    }
    if (finding && finding.data.status === "approved") {
      tx.update(this.repos.findings.ref(organizationId, finding.id), {
        status: "resolved",
        statusReason: `Cleaned up by pull request #${current.data.externalNumber}.`,
        statusChangedBy: actor.uid,
        statusChangedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "finding.resolved",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "finding", id: finding.id },
        metadata: { pullRequestId, externalNumber: current.data.externalNumber },
      });
    }
    return { status: next, changed: true };
  }

  /** Provider access for an opened PR (the gateway re-verifies the repository's identity). */
  private async remoteFor(organizationId: string, pr: PullRequest) {
    if (!pr.externalNumber) throw new ServiceError("conflict", "This pull request hasn't been opened on the provider.");
    const repository = (await this.repos.repositories.get(organizationId, pr.repositoryId)) ?? notFound("Repository");
    if (repository.data.status !== "active") throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.gateway || (this.gateway.supports && !this.gateway.supports(repository))) {
      throw new ServiceError("unavailable", "The Git provider integration isn't configured on this server.");
    }
    try {
      const target = await this.gateway.forRepository(organizationId, repository);
      const remote = await target.provider.getPullRequest(target.connection, target.repo, pr.externalNumber);
      return { ...target, remote };
    } catch (error) {
      throw toDecisionError(error, "read the pull request");
    }
  }

  /**
   * Refreshes status from the provider (never from client input). When the PR
   * is merged, the finding is resolved. `actor` null = background sync or a
   * webhook (recorded as system).
   */
  async sync(actor: Actor | null, organizationId: string, pullRequestId: string): Promise<{ status: PullRequestStatus; changed: boolean }> {
    if (actor) await authorize(this.repos.members, organizationId, actor, "pr.create");
    const pr = (await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request");
    const { remote, provider, connection, repo } = await this.remoteFor(organizationId, pr.data);
    // CI results GitHub reports for the head commit (best effort: checks are information, not a gate here).
    let checks: PullRequest["checks"] = null;
    if (provider.getCommitChecks && remote.headSha && /^[0-9a-f]{40}$/.test(remote.headSha)) {
      try {
        checks = { ...withoutByName(await provider.getCommitChecks(connection, repo, remote.headSha)), sha: remote.headSha };
      } catch {
        checks = null;
      }
    }
    return this.store.runTransaction(async (tx) => {
      const result = await this.applyRemote(tx, organizationId, pullRequestId, remote, { uid: actor?.uid ?? SYSTEM_SYNC, email: actor?.email ?? null });
      if (checks) tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), { checks, updatedAt: serverTimestamp() });
      return result;
    });
  }

  /** Webhook entry point: re-reads every ScanCodeFlag PR with this number in the repository from GitHub. */
  async syncByNumber(organizationId: string, repositoryId: string, externalNumber: number): Promise<{ synced: number }> {
    const matches = await this.repos.pullRequests.findByNumber(organizationId, repositoryId, externalNumber);
    for (const pr of matches) await this.sync(null, organizationId, pr.id);
    return { synced: matches.length };
  }

  /**
   * GitHub's current view of an open pull request and the merge policy's
   * verdict. Read-only: nothing is written. Installation permissions and the
   * repository's merge methods are best effort (GitHub enforces both anyway).
   */
  private async inspectForMerge(organizationId: string, pr: PullRequest, analysedCommit: string | null, preferred?: MergeMethod) {
    const target = await this.remoteFor(organizationId, pr);
    const { provider, connection, repo, remote } = target;
    const settings = await this.settings.get(organizationId, "cleanup");
    const policy = {
      requirePassingChecks: settings.requirePassingChecks ?? true,
      requiredCheckNames: settings.requiredCheckNames ?? [],
      allowMergeWithoutChecks: settings.allowMergeWithoutChecks ?? true,
    };
    let checks: ProviderCommitChecks | null = null;
    let targetHead: string | null = null;
    try {
      if (remote.state === "open" && provider.getCommitChecks && remote.headSha && /^[0-9a-f]{40}$/.test(remote.headSha)) {
        checks = await provider.getCommitChecks(connection, repo, remote.headSha);
      }
      if (remote.state === "open" && pr.kind === "code" && provider.resolveCommit) targetHead = await provider.resolveCommit(connection, repo, pr.baseBranch);
    } catch (error) {
      throw toDecisionError(error, "read the pull request's checks");
    }
    const installation = await provider.getInstallation(connection).catch(() => null);
    const repository = await provider.getRepository(connection, repo).catch(() => null);
    const assessment = assessMerge({
      kind: pr.kind,
      record: { baseBranch: pr.baseBranch, headBranch: pr.headBranch, headCommitSha: pr.headCommitSha, decision: pr.decision },
      remote,
      analysedCommit,
      targetHead,
      checks,
      policy,
      permissions: installation?.permissions,
      allowedMethods: repository?.mergeMethods,
    });
    return { ...target, checks, targetHead, assessment, allowedMethods: repository?.mergeMethods ?? null, method: chooseMergeMethod(preferred, repository?.mergeMethods) };
  }

  /** The analysed commit a code cleanup was built on (null for flag cleanups). */
  private async analysedCommitOf(organizationId: string, pr: PullRequest): Promise<string | null> {
    if (pr.kind !== "code") return null;
    if (pr.baseCommitSha) return pr.baseCommitSha;
    return (await this.repos.patches.get(organizationId, pr.patchId))?.data.baseCommitSha ?? null;
  }

  /**
   * What the pull-request page shows before a merge: GitHub's state, checks,
   * mergeability, the diff GitHub computes and the policy's blockers. Read-only.
   */
  async readiness(actor: Actor, organizationId: string, pullRequestId: string): Promise<MergeReadinessView> {
    await authorize(this.repos.members, organizationId, actor, "findings.read");
    const pr = (await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request");
    const analysedCommit = await this.analysedCommitOf(organizationId, pr.data);
    const inspected = await this.inspectForMerge(organizationId, pr.data, analysedCommit);
    const { provider, connection, repo, remote, checks } = inspected;
    let files: ProviderChangedFile[] = [];
    let additions = 0;
    let deletions = 0;
    const base = analysedCommit ?? pr.data.baseCommitSha;
    const head = remote.state === "merged" ? pr.data.headCommitSha : remote.headSha;
    if (provider.compareCommits && base && head && /^[0-9a-f]{40}$/.test(base) && /^[0-9a-f]{40}$/.test(head)) {
      try {
        const diff = await provider.compareCommits(connection, repo, base, head);
        files = diff.files.slice(0, 100);
        additions = diff.additions;
        deletions = diff.deletions;
      } catch (error) {
        throw toDecisionError(error, "read the pull request's changes");
      }
    }
    const merged = remote.state === "merged";
    return {
      remoteState: remote.state,
      ready: !merged && inspected.assessment.ready && inspected.method !== null,
      blockers: merged ? [] : inspected.assessment.blockers,
      noChecks: inspected.assessment.noChecks,
      requiresNoChecksAck: inspected.assessment.requiresNoChecksAck,
      checks: checks ? withoutByName(checks) : null,
      mergeable: remote.mergeable,
      mergeableState: remote.mergeableState ?? null,
      headSha: remote.headSha ?? null,
      targetHead: inspected.targetHead,
      method: inspected.method,
      allowedMethods: inspected.allowedMethods,
      files,
      additions,
      deletions,
      mergeCommitSha: merged ? (remote.mergeCommitSha ?? null) : null,
    };
  }

  /**
   * Explicit acceptance: merges the PR on GitHub, only when every check
   * passes. Verified, in order: the actor's role; the PR is open and not
   * declined; the typed confirmation (flag key, or the target branch for code
   * cleanups); the patch is still the approved one; GitHub's current PR (same
   * branches, head still the reviewed commit, not a draft, mergeable, no
   * conflicts); for code cleanups the target branch still at the analysed
   * commit; the App's permissions; the organization's check policy. The merge
   * is pinned to the reviewed head SHA, uses a method the repository allows,
   * and is recorded only after GitHub reports the pull request merged. A
   * refused merge leaves the PR open with GitHub's actual reason.
   */
  async accept(actor: Actor, organizationId: string, pullRequestId: string, input: unknown): Promise<AcceptResult> {
    const data = parseInput(acceptPullRequestInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "pr.merge");
    const pr = (await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request");
    if (pr.data.status === "merged") return { status: "merged", merged: true, mergeCommitSha: pr.data.mergeCommitSha, alreadyMerged: true };
    if (pr.data.decision === "declined") throw new ServiceError("conflict", "This pull request was declined, so ScanCodeFlag won't merge it.");
    if (pr.data.status !== "open") throw new ServiceError("conflict", "Only open pull requests can be merged.");
    if (pr.data.kind === "code") {
      if (data.confirmFlagKey !== pr.data.baseBranch) throw new ServiceError("invalid-argument", `Type ${pr.data.baseBranch} to confirm the merge.`);
    } else if (data.confirmFlagKey !== pr.data.flagKey) {
      throw new ServiceError("invalid-argument", "Type the flag key exactly to confirm.");
    }
    const reviewedHead = pr.data.headCommitSha;
    if (!reviewedHead || !/^[0-9a-f]{40}$/.test(reviewedHead)) throw new ServiceError("conflict", "The reviewed head commit isn't recorded, so the merge can't be pinned to it.");

    const patch = await this.repos.patches.get(organizationId, pr.data.patchId);
    if (!patch || patch.data.status !== "approved") throw new ServiceError("conflict", "The cleanup patch is no longer approved, so this pull request can't be merged.");
    if (pr.data.artifactSha256 && patch.data.artifact?.sha256 !== pr.data.artifactSha256) {
      throw new ServiceError("conflict", "The patch changed after this pull request was opened. Generate and approve a new patch.");
    }
    if (pr.data.mergeStartedAt && this.now().getTime() - pr.data.mergeStartedAt.getTime() < MERGE_LOCK_MS) {
      throw new ServiceError("conflict", "A merge of this pull request is already in progress. Refresh in a moment.");
    }

    const analysedCommit = await this.analysedCommitOf(organizationId, pr.data);
    const inspected = await this.inspectForMerge(organizationId, pr.data, analysedCommit, data.mergeMethod);
    const { provider, connection, repo, remote, assessment } = inspected;
    const who = { uid: actor.uid, email: actor.email };
    const checkedAt = this.now().toISOString();

    if (remote.state === "merged") {
      await this.store.runTransaction((tx) => this.applyRemote(tx, organizationId, pullRequestId, remote, who));
      return { status: "merged", merged: true, mergeCommitSha: remote.mergeCommitSha ?? null, alreadyMerged: true };
    }
    const blockers = [...assessment.blockers];
    if (!inspected.method && !blockers.some((b) => b.code === "NO_MERGE_METHOD")) {
      blockers.push({ code: "NO_MERGE_METHOD", message: "The repository doesn't allow any merge method ScanCodeFlag can use." });
    }
    if (blockers.length) {
      const first = blockers[0]!;
      await this.store.runTransaction(async (tx) => {
        await this.applyRemote(tx, organizationId, pullRequestId, remote, who);
        tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), {
          mergeError: { code: first.code.slice(0, 60), message: first.message.slice(0, 500) },
          mergeReadiness: { ready: false, blockers: blockers.slice(0, 20).map((b) => ({ code: b.code.slice(0, 60), message: b.message.slice(0, 500) })), checkedAt },
          updatedAt: serverTimestamp(),
        });
      });
      const transient = blockers.every((b) => b.transient);
      throw new ServiceError(transient ? "unavailable" : "conflict", blockers.map((b) => b.message).join(" "));
    }
    if (assessment.requiresNoChecksAck && !data.acknowledgeNoChecks) {
      throw new ServiceError("invalid-argument", "No CI checks ran for this pull request. Confirm that you want to merge without them.");
    }
    if (!provider.mergePullRequest) throw new ServiceError("unavailable", "This Git provider doesn't support merging from ScanCodeFlag.");
    const method = inspected.method!;

    // Everything checked: record the decision and take the merge lock, then ask GitHub to merge exactly the reviewed commit.
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "pr.merge", tx);
      const current = (await this.repos.pullRequests.get(organizationId, pullRequestId, tx)) ?? notFound("Pull request");
      if (current.data.status !== "open" || current.data.decision === "declined") throw new ServiceError("conflict", "The pull request changed meanwhile. Reload and try again.");
      if (current.data.mergeStartedAt && this.now().getTime() - current.data.mergeStartedAt.getTime() < MERGE_LOCK_MS) {
        throw new ServiceError("conflict", "A merge of this pull request is already in progress. Refresh in a moment.");
      }
      tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), {
        decision: "accepted",
        decidedBy: actor.uid,
        decidedAt: serverTimestamp(),
        decisionReason: null,
        mergeError: null,
        mergeStartedAt: this.now(),
        mergeReadiness: { ready: true, blockers: [], checkedAt },
        // The CI results the merge decision was based on, pinned to the reviewed head commit.
        ...(inspected.checks && reviewedHead ? { checks: { ...withoutByName(inspected.checks), sha: reviewedHead } } : {}),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.accepted",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { externalNumber: pr.data.externalNumber, headSha: reviewedHead, mergeMethod: method, checks: inspected.checks?.state ?? "unavailable", noChecksAcknowledged: assessment.noChecks ? data.acknowledgeNoChecks : null },
      });
    });

    let result: { merged: boolean; sha: string | null; message: string | null };
    try {
      result = await provider.mergePullRequest(connection, repo, pr.data.externalNumber!, {
        sha: reviewedHead,
        method,
        commitTitle: `${pr.data.title} (#${pr.data.externalNumber})`.slice(0, 250),
      });
    } catch (error) {
      const failure = toDecisionError(error, "merge the pull request");
      await this.recordMergeFailure(actor, organizationId, pullRequestId, failure);
      throw failure;
    }
    if (!result.merged) {
      const failure = new ServiceError("conflict", `GitHub didn't merge the pull request${result.message ? `: ${result.message}` : "."} It stays open.`);
      await this.recordMergeFailure(actor, organizationId, pullRequestId, failure);
      throw failure;
    }

    // Confirm with GitHub before recording anything as merged.
    const after = await provider.getPullRequest(connection, repo, pr.data.externalNumber!).catch(() => null);
    if (!after || after.state !== "merged") {
      const failure = new ServiceError(
        "unavailable",
        "GitHub accepted the merge request but doesn't report the pull request as merged yet. Refresh from GitHub in a moment; nothing is shown as merged until GitHub confirms it.",
      );
      await this.recordMergeFailure(actor, organizationId, pullRequestId, failure, "MERGE_UNCONFIRMED");
      throw failure;
    }
    const mergeCommitSha = after.mergeCommitSha ?? result.sha;
    await this.store.runTransaction(async (tx) => {
      await this.applyRemote(tx, organizationId, pullRequestId, { ...after, mergeCommitSha }, who);
      tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), { mergedBy: actor.uid, mergeMethod: method, mergeStartedAt: null, updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.merged",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { externalNumber: pr.data.externalNumber, mergeCommitSha, headSha: reviewedHead, mergeMethod: method, baseBranch: pr.data.baseBranch },
      });
    });
    return { status: "merged", merged: true, mergeCommitSha, alreadyMerged: false };
  }

  private async recordMergeFailure(actor: Actor, organizationId: string, pullRequestId: string, failure: ServiceError, code?: string) {
    await this.store.runTransaction(async (tx) => {
      tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), {
        mergeError: { code: (code ?? `MERGE_${failure.code.toUpperCase().replace(/-/g, "_")}`).slice(0, 60), message: failure.message.slice(0, 500) },
        mergeStartedAt: null,
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.merge_failed",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { code: code ?? failure.code },
      });
    });
  }

  /**
   * Explicit decline: never merges. Verifies the PR on GitHub first; closes it
   * there only when asked (otherwise it stays open for discussion). The patch
   * is rejected and the finding's cleanup marked rejected, so ScanCodeFlag
   * can't merge or reuse this change. Nothing is reverted on any branch.
   */
  async decline(actor: Actor, organizationId: string, pullRequestId: string, input: unknown): Promise<DeclineResult> {
    const data = parseInput(declinePullRequestInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "pr.merge");
    const pr = (await this.repos.pullRequests.get(organizationId, pullRequestId)) ?? notFound("Pull request");
    if (pr.data.status === "merged") throw new ServiceError("conflict", "This pull request is already merged. Declining can't undo a merge; revert it on GitHub if needed.");
    if (pr.data.status === "creating") throw new ServiceError("conflict", "The pull request is still being created. Try again in a moment.");
    if (pr.data.decision === "declined" && (!data.closeOnGitHub || pr.data.status === "closed")) {
      return { status: pr.data.status, closedOnGitHub: pr.data.status === "closed", alreadyDeclined: true };
    }

    const who = { uid: actor.uid, email: actor.email };
    let remote: ProviderPullRequest | null = null;
    if (pr.data.externalNumber) {
      const target = await this.remoteFor(organizationId, pr.data);
      remote = target.remote;
      if (remote.state === "merged") {
        await this.store.runTransaction((tx) => this.applyRemote(tx, organizationId, pullRequestId, remote!, who));
        throw new ServiceError("conflict", "The pull request was merged on GitHub meanwhile. Declining can't undo a merge.");
      }
      if (remote.headBranch !== pr.data.headBranch) throw new ServiceError("conflict", "GitHub reports a different head branch for this pull request. Review it on GitHub.");
      if (data.closeOnGitHub && remote.state === "open") {
        if (!target.provider.closePullRequest) throw new ServiceError("unavailable", "This Git provider doesn't support closing from ScanCodeFlag.");
        try {
          remote = await target.provider.closePullRequest(target.connection, target.repo, pr.data.externalNumber);
        } catch (error) {
          throw toDecisionError(error, "close the pull request");
        }
        if (remote.state === "merged") {
          await this.store.runTransaction((tx) => this.applyRemote(tx, organizationId, pullRequestId, remote!, who));
          throw new ServiceError("conflict", "The pull request was merged on GitHub meanwhile. Declining can't undo a merge.");
        }
        if (remote.state !== "closed") throw new ServiceError("unavailable", "GitHub didn't confirm closing the pull request. It may still be open.");
      }
    }

    const status = await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "pr.merge", tx);
      const patch = await this.repos.patches.get(organizationId, pr.data.patchId, tx);
      const finding = pr.data.kind === "flag" ? await this.repos.findings.get(organizationId, pr.data.findingId, tx) : null;
      const codeFindings = pr.data.kind === "code" ? [...(await this.repos.codeFindings.getMany(organizationId, pr.data.codeFindingIds, tx)).values()] : [];
      const applied = remote ? await this.applyRemote(tx, organizationId, pullRequestId, remote, who) : { status: pr.data.status, changed: false };
      tx.update(this.repos.pullRequests.ref(organizationId, pullRequestId), {
        decision: "declined",
        decidedBy: actor.uid,
        decidedAt: serverTimestamp(),
        decisionReason: data.reason,
        updatedAt: serverTimestamp(),
      });
      if (patch && PATCH_TRANSITIONS[patch.data.status].includes("rejected")) {
        tx.update(this.repos.patches.ref(organizationId, patch.id), {
          status: "rejected",
          rejectedBy: actor.uid,
          rejectedAt: serverTimestamp(),
          rejectionReason: `Pull request declined: ${data.reason}`.slice(0, 500),
          updatedAt: serverTimestamp(),
        });
      }
      for (const cf of codeFindings) {
        if (cf.data.status === "resolved") continue;
        tx.update(this.repos.codeFindings.ref(organizationId, cf.id), {
          status: "rejected",
          rejectionReason: `Cleanup pull request declined: ${data.reason}`.slice(0, 500),
          statusChangedBy: actor.uid,
          statusChangedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      if (finding && finding.data.status === "approved") {
        tx.update(this.repos.findings.ref(organizationId, finding.id), {
          status: "rejected",
          statusReason: `Cleanup pull request declined: ${data.reason}`.slice(0, 500),
          statusChangedBy: actor.uid,
          statusChangedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "pull_request.declined",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "pullRequest", id: pullRequestId },
        metadata: { externalNumber: pr.data.externalNumber, closedOnGitHub: remote?.state === "closed", reason: data.reason },
      });
      return applied.status;
    });
    return { status, closedOnGitHub: remote?.state === "closed", alreadyDeclined: false };
  }

  /** Stale-proposal bookkeeping (reads): the patch and its code findings. */
  private async readStaleTargets(tx: Transaction, organizationId: string, pullRequestId: string) {
    const pr = await this.repos.pullRequests.get(organizationId, pullRequestId, tx);
    if (!pr || pr.data.kind !== "code") return null;
    const patch = await this.repos.patches.get(organizationId, pr.data.patchId, tx);
    const findings = [...(await this.repos.codeFindings.getMany(organizationId, pr.data.codeFindingIds, tx)).values()];
    return { patch, findings };
  }

  /** Marks the proposal stale and returns its findings to review (nothing was changed on GitHub's base branch). */
  private writeStale(tx: Transaction, organizationId: string, targets: NonNullable<Awaited<ReturnType<PullRequestService["readStaleTargets"]>>>, actor: Actor) {
    if (targets.patch && PATCH_TRANSITIONS[targets.patch.data.status].includes("stale")) {
      tx.update(this.repos.patches.ref(organizationId, targets.patch.id), { status: "stale", updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "patch.stale",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: targets.patch.id },
        metadata: { baseCommitSha: targets.patch.data.baseCommitSha },
      });
    }
    for (const f of targets.findings) {
      if (f.data.status !== "accepted") continue;
      tx.update(this.repos.codeFindings.ref(organizationId, f.id), { status: "open", statusChangedBy: actor.uid, statusChangedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
  }

  /** Background refresh of open PRs not synced recently (best effort; errors are skipped). */
  async syncStale(organizationId: string, options: { maxAgeMs?: number; limit?: number } = {}): Promise<{ synced: number; failed: number }> {
    if (!this.gateway) return { synced: 0, failed: 0 };
    const maxAge = options.maxAgeMs ?? 5 * 60 * 1000;
    const [page, repositories] = await Promise.all([
      this.repos.pullRequests.listFiltered(organizationId, { status: "open" }, { limit: 100 }),
      this.repos.repositories.listFiltered(organizationId, {}, "name", { limit: 100 }),
    ]);
    // Simulated PRs left by the removed demo mode have nothing to sync with.
    const legacyDemo = legacyDemoRepositoryIds(repositories.items);
    const cutoff = this.now().getTime() - maxAge;
    const stale = page.items
      .filter((p) => !legacyDemo.has(p.data.repositoryId) && (!p.data.lastSyncedAt || p.data.lastSyncedAt.getTime() <= cutoff))
      .slice(0, options.limit ?? 10);
    let synced = 0;
    let failed = 0;
    for (const p of stale) {
      try {
        await this.sync(null, organizationId, p.id);
        synced++;
      } catch {
        failed++;
      }
    }
    return { synced, failed };
  }
}
