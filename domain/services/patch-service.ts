import { createHash } from "node:crypto";
import { orgCollectionPath } from "@/domain/data/collections";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { SettingsRepository } from "@/domain/data/repositories/settings";
import { applyCodeEdits, type EditTarget } from "@/domain/code-analysis/edits";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import {
  MAX_STORED_DIFF_CHARS,
  PATCH_TRANSITIONS,
  approvePatchInputSchema,
  effectiveClassification,
  generatePatchInputSchema,
  rejectPatchInputSchema,
  type CodeFinding,
  type Patch,
  type PatchFile,
  type PatchStatus,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { DiffService, type FileDiff } from "@/domain/patches/diff";
import { PatchGenerator } from "@/domain/patches/generator";
import { isSafeRepoPath } from "@/domain/patches/paths";
import { evaluatePatchEligibility } from "@/domain/patches/safety";
import {
  CODE_CLEANUP_ENGINE_VERSION,
  PATCH_ENGINE_VERSION,
  type FileTransformResult,
  type PatchIssue,
} from "@/domain/patches/types";
import { PatchValidationService, type ValidationCheck } from "@/domain/patches/validation";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import {
  assertTransition,
  authorize,
  notFound,
  parseInput,
  type Actor,
} from "@/domain/services/access";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Checks ScanCodeFlag deliberately doesn't run: they would execute repository
 * code or need its dependencies installed. Reported on every patch so they're
 * never mistaken for passed checks; CI on the pull request is where they run.
 */
export const SKIPPED_PATCH_CHECKS = [
  {
    code: "TYPECHECK",
    reason:
      "Not run: type checking needs the repository's dependencies, which are never installed.",
  },
  {
    code: "TESTS",
    reason:
      "Not run: repository tests and scripts are never executed. CI on the pull request runs them.",
  },
  {
    code: "CROSS_FILE_REFERENCES",
    reason:
      "Not checked: only the selected files are read; other files' uses of removed code aren't analysed.",
  },
];

/**
 * Object path artifacts had while they were kept in Cloud Storage. Kept only
 * to recognise older patch records; nothing is written there any more.
 */
export function patchArtifactPath(organizationId: string, patchId: string): string {
  return `${orgCollectionPath(organizationId, "patches")}/${patchId}.json`;
}

/**
 * The exact change set a reviewer sees. Patch records keep only its
 * fingerprint (`artifact.sha256`) and per-file hashes in Firestore; the new
 * contents are rebuilt from the analysed commit whenever they're needed
 * (approve, accept, pull request), so no file storage is required. Field order
 * matters: the fingerprint is the SHA-256 of this JSON.
 */
export function flagArtifact(input: Omit<PatchArtifact, "schemaVersion" | "kind" | "engineVersion">): PatchArtifact {
  return {
    schemaVersion: 1,
    patchId: input.patchId,
    organizationId: input.organizationId,
    findingId: input.findingId,
    flagKey: input.flagKey,
    repositoryId: input.repositoryId,
    branch: input.branch,
    keptValue: input.keptValue,
    engineVersion: PATCH_ENGINE_VERSION,
    baseCommitSha: input.baseCommitSha ?? null,
    files: input.files,
  };
}

export function codeArtifact(input: Omit<PatchArtifact, "schemaVersion" | "kind" | "engineVersion" | "flagKey" | "keptValue">): PatchArtifact {
  return {
    schemaVersion: 1,
    kind: "code",
    patchId: input.patchId,
    organizationId: input.organizationId,
    findingId: input.findingId,
    flagKey: null,
    repositoryId: input.repositoryId,
    branch: input.branch,
    keptValue: null,
    engineVersion: CODE_CLEANUP_ENGINE_VERSION,
    baseCommitSha: input.baseCommitSha ?? null,
    files: input.files,
  };
}

/** Fingerprint stored on the patch (`artifact`): no path, nothing to download. */
export function artifactFingerprint(artifact: PatchArtifact): NonNullable<Patch["artifact"]> {
  const bytes = new TextEncoder().encode(JSON.stringify(artifact));
  return { path: "", sha256: sha256(bytes), size: bytes.length };
}

/** The edits one file's code findings ask for, in proposal order (shared by propose and rebuild). */
export function codeEditTargets(findings: readonly { id: string; data: CodeFinding }[]): EditTarget[] {
  return findings.map((g) => ({ findingId: g.id, action: g.data.proposedAction, symbol: g.data.symbol, startLine: g.data.startLine, endLine: g.data.endLine }));
}

export interface PatchArtifact {
  schemaVersion: 1;
  /** Absent in flag artifacts written before code cleanups existed. */
  kind?: "flag" | "code";
  patchId: string;
  organizationId: string;
  findingId: string;
  /** null for code cleanups. */
  flagKey: string | null;
  repositoryId: string;
  branch: string;
  keptValue: boolean | null;
  engineVersion: string;
  /** Commit the original files were read from (absent in artifacts written before it was recorded). */
  baseCommitSha?: string | null;
  /** updated null = delete the file (code cleanups only). */
  files: { path: string; originalSha256: string; updatedSha256: string | null; updated: string | null }[];
}

/**
 * Generates, stores and reviews cleanup patches. Generating never changes the
 * repository; approving records a human decision on a specific, verified diff.
 * Creating a pull request is a separate step (not part of this service).
 */
export class PatchService {
  private readonly settings: SettingsRepository;

  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly sources: ScanSourceFactory | null,
    private readonly now: () => Date = () => new Date(),
    private readonly generator = new PatchGenerator(),
    private readonly validator = new PatchValidationService(),
    private readonly differ = new DiffService(),
  ) {
    this.settings = new SettingsRepository(store);
  }

  async generate(
    actor: Actor,
    organizationId: string,
    input: unknown,
  ): Promise<{ patchId: string; status: PatchStatus }> {
    const data = parseInput(generatePatchInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "patches.generate");
    const finding =
      (await this.repos.findings.get(organizationId, data.findingId)) ?? notFound("Finding");
    const f = finding.data;
    const [flag, analysis, cleanup, repository, scan] = await Promise.all([
      this.repos.flags.get(organizationId, f.flagId),
      this.settings.get(organizationId, "analysis"),
      this.settings.get(organizationId, "cleanup"),
      this.repos.repositories.get(organizationId, f.repositoryId),
      f.scanId ? this.repos.scans.get(organizationId, f.scanId) : Promise.resolve(null),
    ]);
    const scanCommitSha = scan?.data.commitSha ?? null;

    const candidates = [...new Set(f.sourceReferences.map((r) => r.filePath))].sort();
    const approved = [...new Set(data.files ?? candidates)].sort();
    const unknown = approved.filter((p) => !candidates.includes(p));
    if (unknown.length)
      throw new ServiceError(
        "invalid-argument",
        "Only files that reference the flag can be selected.",
      );

    const eligibility = evaluatePatchEligibility(
      {
        classification: effectiveClassification(f),
        status: f.status,
        confidence: f.confidence,
        risk: f.risk,
        permanentState: f.permanentState,
        referenceCount: f.referenceCount,
        storedReferenceCount: f.sourceReferences.length,
        usageSummary: f.usageSummary,
        flagType: flag?.data.classification ?? "unknown",
      },
      {
        minConfidence: analysis.autoCleanupMinConfidence,
        minUsageWindowDays: cleanup.minUsageWindowDays,
        minEvaluations: analysis.minEvaluations,
        permanentStateRatio: analysis.permanentStateRatio,
      },
    );
    const blockers: PatchIssue[] = [...eligibility.blockers];
    const unsafe = approved.filter((p) => !isSafeRepoPath(p));
    if (unsafe.length) {
      blockers.push({
        code: "UNSAFE_PATH",
        message: `Refusing unsafe file path(s): ${unsafe.slice(0, 5).join(", ")}.`,
      });
    }
    if (approved.length > cleanup.maxFilesPerPatch) {
      blockers.push({
        code: "TOO_MANY_FILES",
        message: `A patch can change at most ${cleanup.maxFilesPerPatch} files; select fewer.`,
      });
    }

    const patchId = this.repos.patches.newId(organizationId);
    const base = {
      organizationId,
      kind: "flag" as const,
      codeFindingIds: [],
      title: null,
      deletions: [],
      findingId: finding.id,
      flagId: f.flagId,
      flagKey: f.flagKey,
      repositoryId: f.repositoryId,
      branch: f.branch,
      candidateFiles: candidates,
      approvedFiles: approved,
      engineVersion: PATCH_ENGINE_VERSION,
      findingScanId: f.scanId,
      scanCommitSha,
      generatedBy: actor.uid,
      approvedBy: null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      rejectionReason: null,
    };

    if (blockers.length || eligibility.value === null) {
      await this.persist(actor, organizationId, patchId, {
        ...base,
        status: "blocked",
        keptValue: null,
        blockers,
        files: [],
        summary: {
          filesChanged: 0,
          filesSkipped: 0,
          additions: 0,
          deletions: 0,
          transformations: 0,
        },
        validation: { passed: false, checks: [], skipped: [] },
        warnings: [],
        baseCommitSha: null,
        diff: "",
        diffTruncated: false,
        artifact: null,
      });
      return { patchId, status: "blocked" };
    }

    if (!repository || repository.data.status !== "active")
      throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.sources)
      throw new ServiceError("unavailable", "Repository access isn't configured on this server.");
    // Read every file from one commit: the branch head, resolved once and recorded.
    let source;
    let baseCommitSha: string | null = null;
    try {
      source = await this.sources.open(organizationId, repository, f.branch);
      const head = source.revision ? await source.revision() : null;
      if (head && FULL_SHA.test(head)) {
        baseCommitSha = head;
        source = await this.sources.open(organizationId, repository, head);
      }
    } catch {
      throw new ServiceError(
        "unavailable",
        "The repository couldn't be opened. Check the GitHub connection and try again.",
      );
    }
    const warnings: PatchIssue[] = [];
    if (scanCommitSha && baseCommitSha && scanCommitSha !== baseCommitSha) {
      warnings.push({
        code: "BASE_MOVED_SINCE_SCAN",
        message: `${f.branch} moved since the scan (scanned ${scanCommitSha.slice(0, 7)}, now ${baseCommitSha.slice(0, 7)}). The patch was generated from the current files; review it against the latest code.`,
      });
    }

    const value = eligibility.value;
    const results: FileTransformResult[] = [];
    for (const path of approved) {
      let content: string | null;
      try {
        content = await source.readFile(path);
      } catch {
        content = null;
      }
      results.push(
        this.generator.transformFile(path, content, {
          flagKey: f.flagKey,
          value,
          publicApiPaths: cleanup.publicApiPaths,
        }),
      );
    }

    const approvedSet = new Set(approved);
    const diffs = new Map<string, FileDiff>();
    const checks: ValidationCheck[] = [];
    for (const r of results.filter((x) => x.status === "changed")) {
      const diff = this.differ.fileDiff(r.path, r.original, r.updated);
      diffs.set(r.path, diff);
      checks.push(...this.validator.validateFile(r, diff, approvedSet, f.flagKey));
    }
    const validation = this.validator.report(checks);

    const files: PatchFile[] = results.map((r) => ({
      path: r.path,
      language: r.language.slice(0, 20),
      status: r.status,
      issues: r.issues.slice(0, 20),
      transformations: r.transformations.slice(0, 100),
      removedImports: r.removedImports.slice(0, 50),
      additions: diffs.get(r.path)?.additions ?? 0,
      deletions: diffs.get(r.path)?.deletions ?? 0,
      originalSha256: r.original ? sha256(r.original) : null,
      updatedSha256: r.status === "changed" ? sha256(r.updated) : null,
    }));
    const changed = results.filter((r) => r.status === "changed");
    const skipped = results.filter((r) => r.status === "skipped");
    // Without a pinned commit the reviewed contents can't be rebuilt later, so it can't be approved.
    if (changed.length && !baseCommitSha) {
      warnings.push({
        code: "NO_BASE_COMMIT",
        message: "The repository didn't report the commit these files were read from, so this patch can't be approved. Generate it again.",
      });
    }
    const status: PatchStatus =
      changed.length > 0 && skipped.length === 0 && validation.passed && baseCommitSha ? "ready" : "needs_review";

    // Only the fingerprint is stored; the contents are rebuilt from baseCommitSha when needed.
    const artifact: Patch["artifact"] =
      changed.length && baseCommitSha
        ? artifactFingerprint(
            flagArtifact({
              patchId,
              organizationId,
              findingId: finding.id,
              flagKey: f.flagKey,
              repositoryId: f.repositoryId,
              branch: f.branch,
              keptValue: value,
              baseCommitSha,
              files: changed.map((r) => ({
                path: r.path,
                originalSha256: sha256(r.original),
                updatedSha256: sha256(r.updated),
                updated: r.updated,
              })),
            }),
          )
        : null;

    const diffText = this.differ.combine([...diffs.values()]);
    await this.persist(actor, organizationId, patchId, {
      ...base,
      status,
      keptValue: value,
      blockers: [],
      files,
      summary: {
        filesChanged: changed.length,
        filesSkipped: skipped.length,
        additions: files.reduce((n, x) => n + x.additions, 0),
        deletions: files.reduce((n, x) => n + x.deletions, 0),
        transformations: files.reduce((n, x) => n + x.transformations.length, 0),
      },
      validation: {
        passed: validation.passed,
        checks: validation.checks.slice(0, 1000),
        skipped: SKIPPED_PATCH_CHECKS,
      },
      warnings,
      baseCommitSha,
      diff: diffText.slice(0, MAX_STORED_DIFF_CHARS),
      diffTruncated: diffText.length > MAX_STORED_DIFF_CHARS,
      artifact,
    });
    return { patchId, status };
  }

  /**
   * Writes the patch, supersedes earlier patches for the finding, and audits,
   * in one transaction: concurrent requests (a double click) serialise, so
   * exactly one patch per finding stays active.
   */
  private async persist(
    actor: Actor,
    organizationId: string,
    patchId: string,
    doc: Omit<Patch, "createdAt" | "updatedAt">,
  ): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const previous = await tx.query(this.repos.patches.collection(organizationId), {
        where: [{ field: "findingId", op: "==", value: doc.findingId }],
        limit: 100,
      });
      const batch = tx;
      for (const p of previous) {
        if (PATCH_TRANSITIONS[p.data.status].includes("superseded")) {
          batch.update(this.repos.patches.ref(organizationId, p.id), {
            status: "superseded",
            updatedAt: serverTimestamp(),
          });
        }
      }
      batch.create(this.repos.patches.ref(organizationId, patchId), {
        ...doc,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      } as never);
      stageAuditLog(this.store, batch, {
        organizationId,
        action: "patch.generated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: patchId },
        metadata: {
          findingId: doc.findingId,
          flagKey: doc.flagKey,
          status: doc.status,
          filesChanged: doc.summary.filesChanged,
          filesSkipped: doc.summary.filesSkipped,
          blockers: doc.blockers.map((b) => b.code).join(",") || null,
          engineVersion: doc.engineVersion,
          baseCommitSha: doc.baseCommitSha,
        },
      });
    });
  }

  /**
   * The reviewed change set, rebuilt from the analysed commit (which can't
   * change) with the same deterministic engine, then checked against the
   * fingerprint and per-file hashes recorded at generation. Any difference
   * (another engine version, changed settings, a corrupted record) refuses it.
   */
  async loadArtifact(organizationId: string, patchId: string, patch: Patch): Promise<PatchArtifact> {
    if (!patch.artifact) throw new ServiceError("conflict", "This patch has no changes to apply.");
    if (!patch.baseCommitSha || !FULL_SHA.test(patch.baseCommitSha)) {
      throw new ServiceError("conflict", "This patch didn't record the commit it was built from; generate a new patch.");
    }
    if (patch.engineVersion !== (patch.kind === "code" ? CODE_CLEANUP_ENGINE_VERSION : PATCH_ENGINE_VERSION)) {
      throw new ServiceError("conflict", "This patch was built by an earlier version of the cleanup engine; generate a new patch.");
    }
    const artifact = await this.rebuildArtifact(organizationId, patchId, patch);
    if (artifactFingerprint(artifact).sha256 !== patch.artifact.sha256)
      throw new ServiceError(
        "conflict",
        "The change rebuilt from the analysed commit doesn't match the reviewed patch; generate a new patch.",
      );
    if (artifact.organizationId !== organizationId)
      throw new ServiceError("conflict", "The stored patch belongs to another organization.");
    const corrupt = () =>
      new ServiceError(
        "conflict",
        "The stored patch doesn't match its review record; generate a new patch.",
      );
    if (
      artifact.findingId !== patch.findingId ||
      artifact.flagKey !== patch.flagKey ||
      artifact.repositoryId !== patch.repositoryId
    )
      throw corrupt();
    // Exactly the files that were reviewed as changed, with the reviewed contents; nothing else.
    const reviewed = new Map(
      patch.files.filter((x) => x.status === "changed" || x.status === "deleted").map((x) => [x.path, x]),
    );
    const approvedFiles = new Set(patch.approvedFiles);
    if (!Array.isArray(artifact.files) || artifact.files.length !== reviewed.size) throw corrupt();
    for (const file of artifact.files) {
      const record = reviewed.get(file.path);
      if (!record || !approvedFiles.has(file.path) || !isSafeRepoPath(file.path)) throw corrupt();
      const deleted = record.status === "deleted";
      if (deleted !== (file.updated === null)) throw corrupt();
      if (
        (file.updated === null ? file.updatedSha256 !== null : sha256(file.updated) !== file.updatedSha256) ||
        file.updatedSha256 !== record.updatedSha256 ||
        file.originalSha256 !== record.originalSha256
      )
        throw corrupt();
    }
    return artifact;
  }

  private async rebuildArtifact(organizationId: string, patchId: string, patch: Patch): Promise<PatchArtifact> {
    const commit = patch.baseCommitSha!;
    const repository = await this.repos.repositories.get(organizationId, patch.repositoryId);
    if (!repository || repository.data.status !== "active") throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.sources) throw new ServiceError("unavailable", "Repository access isn't configured on this server.");
    const unreadable = () => new ServiceError("unavailable", "The repository couldn't be read at the analysed commit to rebuild the reviewed change. Try again.");
    const mismatch = () => new ServiceError("conflict", "The change rebuilt from the analysed commit doesn't match the reviewed patch; generate a new patch.");
    let source: Awaited<ReturnType<ScanSourceFactory["open"]>>;
    try {
      source = await this.sources.open(organizationId, repository, commit);
    } catch {
      throw unreadable();
    }
    const read = async (path: string) => {
      if (!isSafeRepoPath(path)) throw mismatch();
      let text: string | null;
      try {
        text = await source.readFile(path);
      } catch {
        throw unreadable();
      }
      if (text === null) throw new ServiceError("conflict", `${path} doesn't exist at the analysed commit; generate a new patch.`);
      return text;
    };
    const reviewed = patch.files.filter((x) => x.status === "changed" || x.status === "deleted");
    const files: PatchArtifact["files"] = [];

    if (patch.kind === "code") {
      const found = await this.repos.codeFindings.getMany(organizationId, patch.codeFindingIds);
      const findings = patch.codeFindingIds.map((id) => {
        const snapshot = found.get(id);
        if (!snapshot) throw new ServiceError("conflict", "A finding of this proposal no longer exists; generate a new proposal.");
        return snapshot;
      });
      for (const file of reviewed) {
        const original = await read(file.path);
        if (file.status === "deleted") {
          files.push({ path: file.path, originalSha256: sha256(original), updatedSha256: null, updated: null });
          continue;
        }
        const result = applyCodeEdits(file.path, original, codeEditTargets(findings.filter((f) => f.data.filePath === file.path)));
        if (result.status === "refused") throw mismatch();
        files.push({ path: file.path, originalSha256: sha256(original), updatedSha256: sha256(result.updated), updated: result.updated });
      }
      return codeArtifact({ patchId, organizationId, findingId: patch.findingId, repositoryId: patch.repositoryId, branch: patch.branch, baseCommitSha: commit, files });
    }

    if (patch.keptValue === null || !patch.flagKey) throw mismatch();
    const cleanup = await this.settings.get(organizationId, "cleanup");
    for (const file of reviewed) {
      const original = await read(file.path);
      const result = this.generator.transformFile(file.path, original, { flagKey: patch.flagKey, value: patch.keptValue, publicApiPaths: cleanup.publicApiPaths });
      if (result.status !== "changed") throw mismatch();
      files.push({ path: file.path, originalSha256: sha256(result.original), updatedSha256: sha256(result.updated), updated: result.updated });
    }
    return flagArtifact({ patchId, organizationId, findingId: patch.findingId, flagKey: patch.flagKey, repositoryId: patch.repositoryId, branch: patch.branch, keptValue: patch.keptValue, baseCommitSha: commit, files });
  }

  /**
   * Explicit approval of a specific diff. Requires: a ready patch, the
   * finding's cleanup already approved, the analysis unchanged since
   * generation, an intact artifact, and (if configured) a different approver.
   */
  async approve(
    actor: Actor,
    organizationId: string,
    patchId: string,
    input: unknown,
  ): Promise<void> {
    const data = parseInput(approvePatchInputSchema, input);
    await authorize(this.repos.members, organizationId, actor, "cleanup.approve");
    const patch = (await this.repos.patches.get(organizationId, patchId)) ?? notFound("Patch");
    if (patch.data.status !== "ready") {
      throw new ServiceError(
        "conflict",
        patch.data.status === "approved"
          ? "This patch is already approved."
          : "Only patches that passed every check can be approved.",
      );
    }
    const artifact = await this.loadArtifact(organizationId, patchId, patch.data);
    await this.assertBaseUnchanged(organizationId, patch.data, artifact);
    const general = await this.settings.get(organizationId, "general");

    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "cleanup.approve", tx);
      const current =
        (await this.repos.patches.get(organizationId, patchId, tx)) ?? notFound("Patch");
      assertTransition(PATCH_TRANSITIONS, current.data.status, "approved", "patch");
      const finding =
        (await this.repos.findings.get(organizationId, current.data.findingId, tx)) ??
        notFound("Finding");
      if (finding.data.status !== "approved")
        throw new ServiceError(
          "conflict",
          "Approve the cleanup for this finding before approving its patch.",
        );
      if (finding.data.scanId !== current.data.findingScanId) {
        throw new ServiceError(
          "conflict",
          "The flag was re-analysed after this patch was generated. Generate a new patch.",
        );
      }
      if (general.requireDistinctApprover && current.data.generatedBy === actor.uid) {
        throw new ServiceError(
          "permission-denied",
          "Another maintainer must approve a patch you generated.",
        );
      }
      tx.update(this.repos.patches.ref(organizationId, patchId), {
        status: "approved",
        approvedBy: actor.uid,
        approvedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "patch.approved",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: patchId },
        metadata: {
          findingId: current.data.findingId,
          flagKey: current.data.flagKey,
          artifactSha256: current.data.artifact?.sha256 ?? null,
          note: data.note ?? null,
        },
      });
    });
  }

  /**
   * Re-reads every changed file on the patch's branch: the reviewed diff must
   * still apply to exactly the content it was generated from. A moved branch
   * that touched these files makes the patch stale; it must be regenerated.
   */
  private async assertBaseUnchanged(
    organizationId: string,
    patch: Patch,
    artifact: PatchArtifact,
  ): Promise<void> {
    const repository = await this.repos.repositories.get(organizationId, patch.repositoryId);
    if (!repository || repository.data.status !== "active")
      throw new ServiceError("conflict", "The repository isn't connected.");
    if (!this.sources)
      throw new ServiceError(
        "unavailable",
        "Repository access isn't configured, so the patch can't be re-verified.",
      );
    let source;
    try {
      source = await this.sources.open(organizationId, repository, patch.branch);
    } catch {
      throw new ServiceError(
        "unavailable",
        "The repository couldn't be opened to re-verify the patch. Try again.",
      );
    }
    for (const file of artifact.files) {
      let current: string | null;
      try {
        current = await source.readFile(file.path);
      } catch {
        throw new ServiceError(
          "unavailable",
          "The repository couldn't be read to re-verify the patch. Try again.",
        );
      }
      if (current === null || sha256(current) !== file.originalSha256) {
        throw new ServiceError(
          "conflict",
          `${file.path} changed on ${patch.branch} since this patch was generated. Generate a new patch.`,
        );
      }
    }
  }

  async reject(
    actor: Actor,
    organizationId: string,
    patchId: string,
    input: unknown,
  ): Promise<void> {
    const data = parseInput(rejectPatchInputSchema, input);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "cleanup.approve", tx);
      const patch =
        (await this.repos.patches.get(organizationId, patchId, tx)) ?? notFound("Patch");
      assertTransition(PATCH_TRANSITIONS, patch.data.status, "rejected", "patch");
      tx.update(this.repos.patches.ref(organizationId, patchId), {
        status: "rejected",
        rejectedBy: actor.uid,
        rejectedAt: serverTimestamp(),
        rejectionReason: data.reason,
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "patch.rejected",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "patch", id: patchId },
        metadata: {
          findingId: patch.data.findingId,
          flagKey: patch.data.flagKey,
          reason: data.reason,
        },
      });
    });
  }
}
