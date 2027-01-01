import { AI_ENV, type AiDiagnosis } from "@/domain/ai/setup";
import { createHash } from "node:crypto";
import { toCodeAiSummary } from "@/domain/ai/code-explanations";
import type { AiCodeOutcome } from "@/domain/ai/types";
import { analyzeRepository } from "@/domain/code-analysis/cross-file";
import { applyCodeEdits, type AppliedDeletion } from "@/domain/code-analysis/edits";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore, type Snapshot } from "@/domain/data/store";
import {
  CODE_FINDING_KIND_LABELS,
  acceptCleanupInputSchema,
  proposeCleanupInputSchema,
  rejectCleanupInputSchema,
  leaveOutCleanupItemInputSchema,
  type CodeFinding,
  type Patch,
  type PatchFile,
  type PatchStatus,
  PATCH_TRANSITIONS,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { DiffService, type FileDiff } from "@/domain/patches/diff";
import { isSafeRepoPath } from "@/domain/patches/paths";
import { codeFilesCollection, codePathsCollection } from "@/domain/scans/artifacts";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { assertTransition, authorize, notFound, parseInput, type Actor } from "@/domain/services/access";
import { CODE_CLEANUP_ENGINE_VERSION } from "@/domain/patches/types";
import { artifactFingerprint, codeArtifact, codeEditTargets, type PatchArtifact, type PatchService } from "@/domain/services/patch-service";
import { pullRequestIdForPatch, type CreatePullRequestResult, type PullRequestService } from "@/domain/services/pull-request-service";

/**
 * Unused-code cleanups, end to end, without touching the repository before
 * an explicit acceptance:
 *
 *   propose  reads the affected files at the scanned commit (read-only),
 *            builds the cleaned versions in memory, re-verifies every target,
 *            stores a reviewable diff and the change set's SHA-256 fingerprint
 *            (Firestore; the new contents are rebuilt from the analysed commit
 *            when accepted, no file storage). GitHub is not written to.
 *   accept   re-checks permissions, that the findings are unchanged and that
 *            the branch still points at the analysed commit (otherwise the
 *            proposal becomes stale), then PullRequestService creates a
 *            branch from that exact commit, one commit and a pull request.
 *            Merging is done by a person on GitHub; ScanCodeFlag records it
 *            only when GitHub confirms.
 *   reject   records the decision and discards the proposal. Nothing on
 *            GitHub changes, except closing an unmerged PR that an earlier
 *            acceptance opened.
 */

export { CODE_CLEANUP_ENGINE_VERSION };
const MAX_FILE_BYTES = 512 * 1024;
const MAX_AI_EXPLANATIONS = 10;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export interface CodeExplainer {
  status(organizationId: string): Promise<"enabled" | "disabled" | "unavailable">;
  /** The organization setting and the provider setup (variable names only). */
  diagnose?(organizationId: string): Promise<AiDiagnosis>;
  /** Builds the context (honouring the organization's withhold-code setting) and asks the provider. */
  explain(organizationId: string, finding: CodeFinding): Promise<AiCodeOutcome>;
  /** Per-scan cost guard (Settings → AI). */
  maxPerScan?(organizationId: string): Promise<number>;
}

export { cleanupStatusOf, type CleanupStatus } from "@/domain/cleanup/status";

export class CodeCleanupService {
  private readonly differ = new DiffService();

  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly sources: ScanSourceFactory | null,
    private readonly patches: PatchService,
    private readonly pullRequests: PullRequestService,
    private readonly ai: CodeExplainer | null = null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async loadFindings(organizationId: string, ids: readonly string[]) {
    const found = await this.repos.codeFindings.getMany(organizationId, ids);
    return ids.map((id) => found.get(id) ?? notFound("Code finding"));
  }

  /** Builds a proposal (diff + artifact) from the scanned commit. Never writes to the repository. */
  async propose(actor: Actor, organizationId: string, input: unknown): Promise<{ patchId: string; status: PatchStatus }> {
    const data = parseInput(proposeCleanupInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "patches.generate");
    const findings = await this.loadFindings(organizationId, [...new Set(data.codeFindingIds)]);
    const first = findings[0]!.data;
    for (const f of findings) {
      if (f.data.repositoryId !== first.repositoryId || f.data.branch !== first.branch || f.data.scanId !== first.scanId) {
        throw new ServiceError("invalid-argument", "Propose cleanups from one repository, branch and scan at a time.");
      }
      if (!f.data.actionable || f.data.proposedAction === "review_only") {
        throw new ServiceError("invalid-argument", `"${f.data.symbol ?? f.data.filePath}" is review-only: the evidence isn't strong enough for an automatic deletion.`);
      }
      if (f.data.status !== "open") throw new ServiceError("conflict", `"${f.data.symbol ?? f.data.filePath}" is ${f.data.status}; only open findings can be proposed.`);
      if (!isSafeRepoPath(f.data.filePath)) throw new ServiceError("invalid-argument", "Unsafe file path.");
    }
    if (!first.commitSha) throw new ServiceError("conflict", "The scan didn't record a commit. Rescan the repository first.");
    const repository = (await this.repos.repositories.get(organizationId, first.repositoryId)) ?? notFound("Repository");
    if (repository.data.status !== "active") throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.sources) throw new ServiceError("unavailable", "Repository access isn't configured on this server.");

    // Re-run the repository-wide analysis over the scan's stored summaries: each selected finding must still be strong.
    const reanalysis = await this.reanalyse(organizationId, first.scanId);
    const strong = new Set(reanalysis.findings.filter((f) => f.actionable).map((f) => f.identity));

    const source = await this.sources.open(organizationId, repository, first.commitSha);
    const byFile = new Map<string, Snapshot<CodeFinding>[]>();
    for (const f of findings) byFile.set(f.data.filePath, [...(byFile.get(f.data.filePath) ?? []), f]);

    const patchFiles: PatchFile[] = [];
    const artifactFiles: PatchArtifact["files"] = [];
    const diffs: FileDiff[] = [];
    const deletions: (AppliedDeletion & { path: string })[] = [];
    const blockers: { code: string; message: string }[] = [];
    const checks: Patch["validation"]["checks"] = [];
    const warnings: { code: string; message: string }[] = [];

    for (const f of findings) {
      const ok = strong.has(f.data.identity);
      checks.push({ code: "REANALYSED", path: f.data.filePath, passed: ok, message: ok ? `Still unused in the scanned commit: ${f.data.symbol ?? f.data.filePath}.` : `No longer strongly unused: ${f.data.symbol ?? f.data.filePath}.` });
      if (!ok) blockers.push({ code: "EVIDENCE_CHANGED", message: `"${f.data.symbol ?? f.data.filePath}" no longer has strong evidence of being unused.` });
    }

    for (const [path, group] of byFile) {
      let original: string | null;
      try {
        original = await source.readFile(path);
      } catch {
        original = null;
      }
      if (original === null) {
        blockers.push({ code: "FILE_UNREADABLE", message: `${path} couldn't be read at the scanned commit.` });
        continue;
      }
      if (original.length > MAX_FILE_BYTES) {
        blockers.push({ code: "FILE_TOO_LARGE", message: `${path} is too large to change automatically.` });
        continue;
      }
      const deleteFile = group.some((g) => g.data.proposedAction === "delete_file");
      if (deleteFile) {
        if (group.length > 1) {
          blockers.push({ code: "CONFLICTING_CHANGES", message: `${path} would be deleted; don't combine it with other changes to the same file.` });
          continue;
        }
        const d = this.differ.fileDiff(path, original, "");
        diffs.push({ ...d, text: d.text.replace(`diff --git a/${path} b/${path}\n`, `diff --git a/${path} b/${path}\ndeleted file mode 100644\n`).replace(`+++ b/${path}`, "+++ /dev/null") });
        const lines = original.split(/\r?\n/).length;
        deletions.push({ findingId: group[0]!.id, path, startLine: 1, endLine: lines, description: `Delete ${path} (${lines} lines): nothing imports it.` });
        patchFiles.push(fileRecord(path, "deleted", original, null, d, []));
        artifactFiles.push({ path, originalSha256: sha256(original), updatedSha256: null, updated: null });
        checks.push({ code: "NO_IMPORTERS", path, passed: true, message: "No file in the scanned commit imports, requires or re-exports it." });
        continue;
      }
      const result = applyCodeEdits(path, original, codeEditTargets(group));
      if (result.status === "refused") {
        for (const p of result.problems) blockers.push({ code: p.code, message: p.message });
        patchFiles.push(fileRecord(path, "skipped", original, null, null, result.problems.map((p) => ({ code: p.code.slice(0, 60), message: p.message.slice(0, 500) }))));
        continue;
      }
      const d = this.differ.fileDiff(path, original, result.updated);
      diffs.push(d);
      deletions.push(...result.deletions.map((x) => ({ ...x, path })));
      patchFiles.push(fileRecord(path, "changed", original, result.updated, d, []));
      artifactFiles.push({ path, originalSha256: sha256(original), updatedSha256: sha256(result.updated), updated: result.updated });
      checks.push({ code: "SYNTAX", path, passed: true, message: "The cleaned file parses without syntax errors." });
      checks.push({ code: "TARGETS_VERIFIED", path, passed: true, message: `Each target was found again and is still unused (${result.deletions.length}).` });
      if (result.followUps.length) {
        warnings.push({ code: "FOLLOW_UP", message: `${path}: ${result.followUps.slice(0, 5).join(", ")} would become unused; they are left in place (rescan to review them).` });
      }
    }

    const status: PatchStatus = blockers.length ? "blocked" : "ready";
    const patchId = this.repos.patches.newId(organizationId);
    // Only the fingerprint is stored; accepting rebuilds the contents from the scanned commit.
    const artifact: Patch["artifact"] =
      status === "ready"
        ? artifactFingerprint(codeArtifact({ patchId, organizationId, findingId: findings[0]!.id, repositoryId: first.repositoryId, branch: first.branch, baseCommitSha: first.commitSha, files: artifactFiles }))
        : null;

    const title = proposalTitle(findings.map((f) => f.data));
    const diff = this.differ.combine(diffs);
    const doc: Omit<Patch, "createdAt" | "updatedAt"> = {
      organizationId,
      kind: "code",
      findingId: findings[0]!.id,
      flagId: null,
      flagKey: null,
      codeFindingIds: findings.map((f) => f.id),
      title,
      deletions: deletions.slice(0, 200).map((d) => ({ findingId: d.findingId, path: d.path, startLine: d.startLine, endLine: Math.max(d.endLine, d.startLine), description: d.description.slice(0, 300) })),
      repositoryId: first.repositoryId,
      branch: first.branch,
      status,
      keptValue: null,
      blockers: blockers.slice(0, 20).map((b) => ({ code: b.code.slice(0, 60), message: b.message.slice(0, 500) })),
      candidateFiles: [...byFile.keys()],
      approvedFiles: [...byFile.keys()],
      files: patchFiles,
      summary: {
        filesChanged: patchFiles.filter((f) => f.status === "changed" || f.status === "deleted").length,
        filesSkipped: patchFiles.filter((f) => f.status === "skipped").length,
        additions: patchFiles.reduce((n, f) => n + f.additions, 0),
        deletions: patchFiles.reduce((n, f) => n + f.deletions, 0),
        transformations: deletions.length,
      },
      validation: {
        passed: status === "ready" && checks.every((c) => c.passed),
        checks: checks.slice(0, 1000).map((c) => ({ ...c, code: c.code.slice(0, 40), message: c.message.slice(0, 500) })),
        skipped: [
          { code: "TESTS_NOT_RUN", reason: "ScanCodeFlag never runs repository code (tests, linters, builds). The repository's CI checks run on the pull request and are shown after it opens." },
          { code: "TYPECHECK_NOT_RUN", reason: "Type checking needs the project's dependencies installed; only syntax and references were checked." },
        ],
      },
      warnings: warnings.slice(0, 20).map((w) => ({ code: w.code.slice(0, 60), message: w.message.slice(0, 500) })),
      baseCommitSha: first.commitSha,
      scanCommitSha: first.commitSha,
      diff: diff.slice(0, 200_000),
      diffTruncated: diff.length > 200_000,
      artifact,
      engineVersion: CODE_CLEANUP_ENGINE_VERSION,
      findingScanId: first.scanId,
      generatedBy: actor.uid,
      approvedBy: null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      rejectionReason: null,
    };

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "patches.generate", tx);
      // Older proposals covering any of these findings are replaced (never two active proposals for one finding).
      const previous = new Map<string, Snapshot<Patch>>();
      for (const id of doc.codeFindingIds) {
        for (const p of await tx.query(this.repos.patches.collection(organizationId), { where: [{ field: "codeFindingIds", op: "array-contains", value: id }], limit: 50 })) previous.set(p.id, p);
      }
      for (const p of previous.values()) {
        if (p.data.status === "approved") throw new ServiceError("conflict", "A cleanup that includes this code was already accepted. Finish or reject it first.");
        if (PATCH_TRANSITIONS[p.data.status].includes("superseded")) tx.update(this.repos.patches.ref(organizationId, p.id), { status: "superseded", updatedAt: serverTimestamp() });
      }
      tx.create(this.repos.patches.ref(organizationId, patchId), { ...doc, createdAt: serverTimestamp(), updatedAt: serverTimestamp() } as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "cleanup.proposed",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: patchId },
        metadata: { status, findings: doc.codeFindingIds.length, files: doc.summary.filesChanged, deletions: doc.summary.deletions, baseCommitSha: first.commitSha },
      });
    });

    await this.explainMissing(organizationId, findings.filter((f) => !f.data.aiSummary).slice(0, MAX_AI_EXPLANATIONS), actor);
    return { patchId, status };
  }

  /**
   * Explicit acceptance. Revalidates, then creates the branch, commit and pull
   * request (PullRequestService). Never pushes to the base branch.
   */
  async accept(actor: Actor, organizationId: string, input: unknown): Promise<CreatePullRequestResult & { stale?: boolean }> {
    const data = parseInput(acceptCleanupInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "pr.create");
    await authorize(this.repos.members, organizationId, actor, "cleanup.approve");
    const patch = (await this.repos.patches.get(organizationId, data.patchId)) ?? notFound("Proposal");
    if (patch.data.kind !== "code") throw new ServiceError("invalid-argument", "Not a code cleanup proposal.");

    // A failed earlier attempt resumes through the PR service (same approvals).
    const existing = await this.repos.pullRequests.get(organizationId, pullRequestIdForPatch(data.patchId));
    if (existing) return this.pullRequests.create(actor, organizationId, { patchId: data.patchId, approve: true, confirmFlagKey: data.patchId, draft: data.draft });

    if (patch.data.status === "stale") throw new ServiceError("conflict", "The repository changed after this proposal was generated. Rescan and review a new proposal.");
    if (patch.data.status !== "ready") throw new ServiceError("conflict", patch.data.status === "approved" ? "This proposal was already accepted." : "Only proposals that passed every check can be accepted.");
    await this.patches.loadArtifact(organizationId, patch.id, patch.data);
    const findings = await this.loadFindings(organizationId, patch.data.codeFindingIds);
    for (const f of findings) {
      if (f.data.status !== "open") throw new ServiceError("conflict", `"${f.data.symbol ?? f.data.filePath}" is ${f.data.status}; generate a new proposal.`);
      if (f.data.scanId !== patch.data.findingScanId) throw new ServiceError("conflict", "The code was re-analysed after this proposal was generated. Review the new proposal.");
    }
    const repository = (await this.repos.repositories.get(organizationId, patch.data.repositoryId)) ?? notFound("Repository");
    if (repository.data.status !== "active") throw new ServiceError("conflict", "The repository isn't connected.");

    // Early staleness check (the PR service checks again right before branching).
    if (this.sources) {
      const head = await (await this.sources.open(organizationId, repository, patch.data.branch)).revision?.();
      if (head && head !== patch.data.baseCommitSha) {
        await this.store.runTransaction(async (tx) => {
          const current = (await this.repos.patches.get(organizationId, data.patchId, tx)) ?? notFound("Proposal");
          assertTransition(PATCH_TRANSITIONS, current.data.status, "stale", "proposal");
          tx.update(this.repos.patches.ref(organizationId, data.patchId), { status: "stale", updatedAt: serverTimestamp() });
          stageAuditLog(this.store, tx, {
            organizationId,
            action: "patch.stale",
            actorUid: actor.uid,
            actorEmail: actor.email,
            target: { type: "patch", id: data.patchId },
            metadata: { baseCommitSha: patch.data.baseCommitSha, headSha: head },
          });
        });
        return { pullRequestId: pullRequestIdForPatch(data.patchId), status: "failed", externalUrl: null, created: false, stale: true, error: { code: "BASE_CHANGED", message: `${patch.data.branch} moved to ${head.slice(0, 7)} after the analysis (${patch.data.baseCommitSha?.slice(0, 7)}). Rescan and review a new proposal.` } };
      }
    }

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "cleanup.approve", tx);
      const current = (await this.repos.patches.get(organizationId, data.patchId, tx)) ?? notFound("Proposal");
      const fresh = await this.repos.codeFindings.getMany(organizationId, patch.data.codeFindingIds, tx);
      assertTransition(PATCH_TRANSITIONS, current.data.status, "approved", "proposal");
      for (const id of patch.data.codeFindingIds) if (fresh.get(id)?.data.status !== "open") throw new ServiceError("conflict", "A finding in this proposal changed. Generate a new proposal.");
      tx.update(this.repos.patches.ref(organizationId, data.patchId), { status: "approved", approvedBy: actor.uid, approvedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      for (const id of patch.data.codeFindingIds) {
        tx.update(this.repos.codeFindings.ref(organizationId, id), { status: "accepted", statusChangedBy: actor.uid, statusChangedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      }
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "cleanup.accepted",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: data.patchId },
        metadata: { findings: patch.data.codeFindingIds.length, baseCommitSha: patch.data.baseCommitSha, artifactSha256: patch.data.artifact?.sha256 ?? null },
      });
    });
    return this.pullRequests.create(actor, organizationId, { patchId: data.patchId, approve: true, confirmFlagKey: data.patchId, draft: data.draft });
  }

  /** Records a rejection and discards the proposal. The repository is never changed. */
  async reject(actor: Actor, organizationId: string, input: unknown): Promise<{ closedPullRequest: boolean }> {
    const data = parseInput(rejectCleanupInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "cleanup.approve");
    const patch = (await this.repos.patches.get(organizationId, data.patchId)) ?? notFound("Proposal");
    if (patch.data.kind !== "code") throw new ServiceError("invalid-argument", "Not a code cleanup proposal.");
    const reason = data.reason?.trim() || "Rejected in ScanCodeFlag.";

    const pr = await this.repos.pullRequests.get(organizationId, pullRequestIdForPatch(data.patchId));
    if (pr?.data.status === "merged") throw new ServiceError("conflict", "This cleanup was already merged on GitHub. Rejecting can't undo a merge; revert the merge commit on GitHub if needed.");
    if (pr?.data.status === "creating") throw new ServiceError("conflict", "The pull request is still being created. Try again in a moment.");
    if (pr && pr.data.status === "open") {
      // An earlier acceptance opened a PR: close it (unmerged). The base branch was never changed.
      await this.pullRequests.decline(actor, organizationId, pr.id, { confirm: true, closeOnGitHub: true, reason: reason.length >= 3 ? reason : "Rejected in ScanCodeFlag." });
    }

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "cleanup.approve", tx);
      const current = (await this.repos.patches.get(organizationId, data.patchId, tx)) ?? notFound("Proposal");
      const findings = await this.repos.codeFindings.getMany(organizationId, current.data.codeFindingIds, tx);
      if (current.data.status !== "rejected") {
        if (!PATCH_TRANSITIONS[current.data.status].includes("rejected")) throw new ServiceError("conflict", `A ${current.data.status} proposal can't be rejected.`);
        tx.update(this.repos.patches.ref(organizationId, data.patchId), {
          status: "rejected",
          rejectedBy: actor.uid,
          rejectedAt: serverTimestamp(),
          rejectionReason: reason.slice(0, 500),
          // Discard the unapproved change: the reviewable diff and its fingerprint.
          diff: "",
          diffTruncated: false,
          artifact: null,
          updatedAt: serverTimestamp(),
        });
      }
      for (const f of findings.values()) {
        if (f.data.status === "resolved") continue;
        tx.update(this.repos.codeFindings.ref(organizationId, f.id), {
          status: "rejected",
          rejectionReason: reason.slice(0, 500),
          statusChangedBy: actor.uid,
          statusChangedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "cleanup.rejected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: data.patchId },
        metadata: { findings: current.data.codeFindingIds.length, reason: reason.slice(0, 200), closedPullRequest: pr?.data.status === "open" },
      });
    });
    return { closedPullRequest: pr?.data.status === "open" };
  }

  /**
   * Rejects one change of a proposal that isn't accepted yet, and proposes the
   * others again (the old proposal is superseded). Nothing is written to GitHub:
   * proposals are built from the scanned commit only.
   */
  async leaveOut(actor: Actor, organizationId: string, input: unknown): Promise<{ patchId: string; status: PatchStatus }> {
    const data = parseInput(leaveOutCleanupItemInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "cleanup.approve");
    const patch = (await this.repos.patches.get(organizationId, data.patchId)) ?? notFound("Proposal");
    if (patch.data.kind !== "code") throw new ServiceError("invalid-argument", "Not a code cleanup proposal.");
    if (!patch.data.codeFindingIds.includes(data.codeFindingId)) throw new ServiceError("invalid-argument", "That change isn't part of this proposal.");
    if (patch.data.codeFindingIds.length < 2) throw new ServiceError("invalid-argument", "This proposal has only one change: reject the proposal instead.");
    if (patch.data.status !== "ready" && patch.data.status !== "blocked") {
      throw new ServiceError("conflict", `A ${patch.data.status} proposal can't be changed; ${patch.data.status === "approved" ? "it was already accepted" : "generate a new one"}.`);
    }
    const reason = data.reason?.trim() || "Left out of the cleanup in ScanCodeFlag.";

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "cleanup.approve", tx);
      const current = (await this.repos.patches.get(organizationId, data.patchId, tx)) ?? notFound("Proposal");
      if (current.data.status !== "ready" && current.data.status !== "blocked") throw new ServiceError("conflict", "The proposal changed. Reload it.");
      const finding = (await this.repos.codeFindings.get(organizationId, data.codeFindingId, tx)) ?? notFound("Code finding");
      if (finding.data.status !== "open") throw new ServiceError("conflict", `"${finding.data.symbol ?? finding.data.filePath}" is ${finding.data.status}.`);
      tx.update(this.repos.codeFindings.ref(organizationId, data.codeFindingId), {
        status: "rejected",
        rejectionReason: reason.slice(0, 500),
        statusChangedBy: actor.uid,
        statusChangedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "cleanup.item_rejected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "code_finding", id: data.codeFindingId },
        metadata: { patchId: data.patchId, reason: reason.slice(0, 200), remaining: current.data.codeFindingIds.length - 1 },
      });
    });
    // The remaining changes, regenerated and re-validated from the scanned commit (supersedes the old proposal).
    return this.propose(actor, organizationId, { codeFindingIds: patch.data.codeFindingIds.filter((id) => id !== data.codeFindingId) });
  }

  /** Reopens a rejected finding so a later proposal can include it. */
  async reopen(actor: Actor, organizationId: string, codeFindingId: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "findings.manage", tx);
      const f = (await this.repos.codeFindings.get(organizationId, codeFindingId, tx)) ?? notFound("Code finding");
      if (f.data.status !== "rejected") throw new ServiceError("conflict", "Only rejected findings can be reopened.");
      tx.update(this.repos.codeFindings.ref(organizationId, codeFindingId), { status: "open", rejectionReason: null, statusChangedBy: actor.uid, statusChangedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, { organizationId, action: "code_finding.reopened", actorUid: actor.uid, actorEmail: actor.email, target: { type: "codeFinding", id: codeFindingId }, metadata: {} });
    });
  }

  /** Whether AI explanations are available for the organization (for honest UI messages). */
  async aiStatus(organizationId: string): Promise<"enabled" | "disabled" | "unavailable"> {
    return this.ai ? this.ai.status(organizationId) : "unavailable";
  }

  /** Why AI explanations are or aren't available (names of missing variables, never values). */
  async aiDiagnosis(organizationId: string): Promise<AiDiagnosis> {
    if (this.ai?.diagnose) return this.ai.diagnose(organizationId);
    return { orgEnabled: false, provider: { configured: false, missing: [AI_ENV.apiKey], optional: [] } };
  }

  /** On-demand AI explanation (advisory text only). */
  async explain(actor: Actor, organizationId: string, codeFindingId: string): Promise<{ status: "succeeded" | "failed" | "disabled" | "unavailable" }> {
    await authorize(this.repos.members, organizationId, actor, "findings.manage");
    const f = (await this.repos.codeFindings.get(organizationId, codeFindingId)) ?? notFound("Code finding");
    return this.explainMissing(organizationId, [f], actor, true).then((r) => ({ status: r }));
  }

  private async explainMissing(organizationId: string, findings: Snapshot<CodeFinding>[], actor: Actor, force = false): Promise<"succeeded" | "failed" | "disabled" | "unavailable"> {
    if (!this.ai || !findings.length) return "disabled";
    const status = await this.ai.status(organizationId);
    if (status !== "enabled") return status;
    let last: "succeeded" | "failed" = "succeeded";
    for (const f of findings) {
      if (!force && f.data.aiSummary) continue;
      const outcome = await this.ai.explain(organizationId, f.data);
      last = outcome.status;
      const aiSummary = toCodeAiSummary(outcome, f.data, this.now());
      const batch = this.store.batch();
      batch.update(this.repos.codeFindings.ref(organizationId, f.id), { aiSummary, updatedAt: serverTimestamp() });
      stageAuditLog(this.store, batch, {
        organizationId,
        action: "code_finding.explained",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "codeFinding", id: f.id },
        metadata: { status: outcome.status, provider: aiSummary.provider, model: aiSummary.model },
      });
      await batch.commit();
    }
    return last;
  }

  /** Repository-wide analysis again, from the scan's stored per-file summaries. */
  private async reanalyse(organizationId: string, scanId: string) {
    const files = await this.store.query(codeFilesCollection(organizationId, scanId));
    const chunks = (await this.store.query(codePathsCollection(organizationId, scanId))).sort((a, b) => a.data.index - b.data.index);
    const summaries = files.map((f) => f.data.summary);
    const allPaths = chunks.flatMap((c) => c.data.paths);
    return analyzeRepository({ summaries, allPaths: allPaths.length ? allPaths : summaries.map((s) => s.path), listingTruncated: chunks.some((c) => c.data.truncated) });
  }
}

function fileRecord(path: string, status: PatchFile["status"], original: string, updated: string | null, diff: FileDiff | null, issues: PatchFile["issues"]): PatchFile {
  return {
    path,
    language: (/\.(tsx?|mts|cts)$/i.test(path) ? "typescript" : "javascript").slice(0, 20),
    status,
    issues,
    transformations: [],
    removedImports: [],
    additions: diff?.additions ?? 0,
    deletions: diff?.deletions ?? 0,
    originalSha256: sha256(original),
    updatedSha256: status === "changed" && updated !== null ? sha256(updated) : null,
  };
}

/** "Remove unused import formatPrice in src/money.ts", "Remove 4 unused items in 2 files". */
export function proposalTitle(findings: readonly Pick<CodeFinding, "kind" | "symbol" | "filePath">[]): string {
  if (findings.length === 1) {
    const f = findings[0]!;
    if (f.kind === "unused_file") return `delete unused file ${f.filePath}`.slice(0, 200);
    if (f.kind === "unreachable_code") return `remove unreachable code in ${f.filePath}`.slice(0, 200);
    return `remove ${CODE_FINDING_KIND_LABELS[f.kind].toLowerCase()} ${f.symbol ?? ""} in ${f.filePath}`.replace(/\s+/g, " ").slice(0, 200);
  }
  const files = new Set(findings.map((f) => f.filePath));
  return `remove ${findings.length} unused code items in ${files.size === 1 ? [...files][0] : `${files.size} files`}`.slice(0, 200);
}

