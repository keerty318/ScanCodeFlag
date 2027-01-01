import { isMissingBucketError } from "@/domain/data/file-store";
import { analyzeFlag } from "@/domain/analysis/analyze";
import { buildFlagSignals } from "@/domain/analysis/signals";
import { healthToFindingDraft } from "@/domain/analysis/to-finding";
import { buildAiContext } from "@/domain/ai/context";
import { toStoredAiResult } from "@/domain/ai/enrichment";
import { explainCodeFindingsBatch, isCodeAnalysisFile, recordCodeFindings, recordCodePaths, summarizeForAnalysis } from "@/domain/scans/code-findings";
import { buildScanReport, storeScanReport } from "@/domain/reports/build";
import { classifyListed, depthFor, languageOf, type CoverageEntry } from "@/domain/scans/coverage";
import { loadCoverageSummary, recordBatchCoverage, recordListingCoverage } from "@/domain/scans/coverage-store";

/** Configuration and markup read for references to code (package.json entries, tsconfig aliases, <script src>). */
const ANALYSIS_INPUT = /(\.(json|ya?ml|html?|css|properties|toml)$)|(^|\/)\.env/i;
import { AI_PROMPT_VERSION } from "@/domain/ai/types";
import { buildScanSummaryContext, emptySummary, toStoredScanSummary } from "@/domain/ai/scan-summary";
import { DEFAULT_AI_CONFIG, estimateTokens, SCAN_SUMMARY_MAX_OUTPUT_TOKENS, SCAN_SUMMARY_SYSTEM_PROMPT } from "@/domain/ai/service";
import { AI_ENV, aiWarningFor } from "@/domain/ai/setup";
import type { HealthResult } from "@/domain/analysis/types";
import { flagIdForKey } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { arrayUnion, serverTimestamp, writeInBatches, type DataStore, type Snapshot } from "@/domain/data/store";
import { ProviderError, ProviderNotFoundError, ProviderAuthError, ProviderPermissionError } from "@/domain/integrations/repository-provider";
import { CLEANUP_ELIGIBLE, HEALTH_CLASSIFICATIONS, RISK_LEVELS, type Repository, type Scan, type ScanAiSummary, type ScanSummary, type WorkStage } from "@/domain/models";
import {
  MAX_STATE_DECLARATIONS,
  MAX_STATE_REFERENCES,
  MAX_STATE_RELATIONS,
  flagStateDoc,
  flagStatesCollection,
  type FlagState,
  type HealthSnapshot,
  type StateDeclaration,
  type StateReference,
  type StateRelation,
} from "@/domain/scans/artifacts";

/** Dependency manifests read per scan (monorepos can have many), and their size cap. */
const MAX_MANIFESTS = 20;
const MAX_DYNAMIC_FILES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_MANIFEST_BYTES = 512 * 1024;
import { StageError, type ScanPipelineConfig, type ScanPipelinePorts } from "@/domain/scans/ports";
import type { FindingService } from "@/domain/services/finding-service";
import type { FlagService } from "@/domain/services/flag-service";

export interface StageMessage {
  code: string;
  message: string;
}

export interface StageContext {
  organizationId: string;
  scanId: string;
  scan: Scan;
  now: Date;
}

export type StageOutcome =
  | {
    kind: "continue";
    cursor: number;
    fraction: number;
    patch: Partial<Pick<Scan, "filesScanned" | "totalFiles" | "aiSummary">>;
    warnings: StageMessage[];
  }
  | {
    kind: "done";
    patch: Partial<Pick<Scan, "filesScanned" | "flagsDetected" | "findingsGenerated" | "totalFiles" | "summary" | "commitSha" | "sdkDependencies" | "repositoryActivity" | "codeAnalysis" | "report" | "coverage" | "aiSummary">>;
    warnings: StageMessage[];
    /** A non-critical stage degraded: the scan will end partially_completed. */
    degraded?: boolean;
  };

/** Stages whose failure degrades the scan instead of failing it. */
export const NON_CRITICAL_STAGES: readonly WorkStage[] = ["loading_usage_logs", "ai_enrichment"];

export interface StageDeps {
  store: DataStore;
  repos: Repositories;
  flags: FlagService;
  findings: FindingService;
  ports: ScanPipelinePorts;
  config: ScanPipelineConfig;
}

/** Provider failures → retryable (rate limits, outages) or permanent (access, not found). */
function wrapSourceError(error: unknown): never {
  if (error instanceof StageError) throw error;
  if (error instanceof ProviderNotFoundError) throw new StageError("REPOSITORY_UNAVAILABLE", "The repository or branch could not be found.");
  if (error instanceof ProviderAuthError || error instanceof ProviderPermissionError) {
    throw new StageError("REPOSITORY_ACCESS_DENIED", "Access to the repository was denied. Reconnect the integration.");
  }
  if (error instanceof ProviderError) throw new StageError("PROVIDER_UNAVAILABLE", error.message, { retryable: true });
  throw error;
}

async function loadRepository(deps: StageDeps, ctx: StageContext): Promise<Snapshot<Repository>> {
  const repo = await deps.repos.repositories.get(ctx.organizationId, ctx.scan.repositoryId);
  if (!repo) throw new StageError("REPOSITORY_NOT_FOUND", "The repository no longer exists.");
  if (repo.data.status !== "active") throw new StageError("REPOSITORY_INACTIVE", `The repository is ${repo.data.status}.`);
  return repo;
}

/**
 * Opens the repository at the scan's pinned commit once fetching_repository
 * recorded it, so every batch reads the same snapshot (and the same file list)
 * even if the branch moves during the scan.
 */
async function scannableFiles(deps: StageDeps, ctx: StageContext, repo: Snapshot<Repository>, ref: string = ctx.scan.commitSha ?? ctx.scan.branch) {
  try {
    const source = await deps.ports.sources.open(ctx.organizationId, repo, ref);
    const engine = await deps.ports.engineFor(ctx.organizationId);
    const listed = await source.listFiles();
    // Eligible = supported, included, not secret/generated, and small enough to read (see domain/scans/coverage.ts).
    const files = listed.filter((f) => classifyListed(f.path, f.size, engine).status === "eligible").sort((a, b) => a.path.localeCompare(b.path));
    const manifests = listed.filter((f) => engine.isManifest(f.path)).sort((a, b) => a.path.localeCompare(b.path));
    return { source, engine, files, manifests, listed };
  } catch (error) {
    wrapSourceError(error);
  }
}

async function allStates(deps: StageDeps, ctx: StageContext): Promise<Snapshot<FlagState>[]> {
  return deps.store.query(flagStatesCollection(ctx.organizationId, ctx.scanId));
}

/** Says what the branch contained, so "0 files" is never ambiguous. */
export function noScannableFilesWarning(paths: readonly string[]): StageMessage {
  if (!paths.length) return { code: "NO_SCANNABLE_FILES", message: "This branch contains no files." };
  const counts = new Map<string, number>();
  for (const path of paths) {
    const name = path.split("/").pop() ?? path;
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "(no extension)";
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  const found = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([ext, n]) => `${ext} (${n})`).join(", ");
  return {
    code: "NO_SCANNABLE_FILES",
    message:
      `None of the ${paths.length} file(s) on this branch can be scanned (found: ${found}). Supported: TypeScript, JavaScript, Python, Java, Go, inline <script> code in HTML, and JSON/YAML/.properties/.env configuration files, subject to the include/exclude globs in Settings → Rules.`,
  };
}

// ---------------------------------------------------------------- fetching_repository

async function fetchingRepository(deps: StageDeps, ctx: StageContext): Promise<StageOutcome> {
  const repo = await loadRepository(deps, ctx);
  // Resolve the branch to a commit first, then list files at that exact commit: the file
  // list, every batch and the recorded commitSha all describe the same snapshot.
  let commitSha = ctx.scan.commitSha;
  if (!commitSha) {
    try {
      const atBranch = await deps.ports.sources.open(ctx.organizationId, repo, ctx.scan.branch);
      commitSha = atBranch.revision ? await atBranch.revision() : null;
    } catch (error) {
      wrapSourceError(error);
    }
  }
  const { source, engine, files, manifests, listed } = await scannableFiles(deps, ctx, repo, commitSha ?? ctx.scan.branch);
  // Which code files exist on the branch, for the unused-code analysis (paths only).
  const listingTruncated = source.listingTruncated?.() ?? false;
  await recordCodePaths(deps.store, ctx.organizationId, ctx.scanId, listed.filter((f) => !engine.isExcluded(f.path)).map((f) => f.path), listingTruncated);
  // Coverage: every listed file that won't be read, and why.
  await recordListingCoverage(deps.store, ctx.organizationId, ctx.scanId, listed, engine, listingTruncated);
  // Flag SDKs in dependency manifests (read as data; nothing is installed or run).
  const sdkDependencies: Scan["sdkDependencies"] = [];
  for (const manifest of manifests.slice(0, MAX_MANIFESTS)) {
    if (manifest.size !== null && manifest.size > MAX_MANIFEST_BYTES) continue;
    let content: string | null;
    try {
      content = await source.readFile(manifest.path);
    } catch (error) {
      wrapSourceError(error);
    }
    if (content !== null) sdkDependencies.push(...engine.scanManifest(manifest.path, content));
  }
  const warnings: StageMessage[] = files.length ? [] : [noScannableFilesWarning(listed.map((f) => f.path))];
  if (source.listingTruncated?.()) {
    warnings.push({
      code: "FILE_LIST_TRUNCATED",
      message: "GitHub returned only part of this very large repository's file list; files beyond it weren't scanned.",
    });
  }

  // Recent commit activity feeds the repository-activity signal. It's enrichment: failures only warn.
  let repositoryActivity: Scan["repositoryActivity"] = ctx.scan.repositoryActivity;
  if (!repositoryActivity && source.activity) {
    try {
      const activity = await source.activity(new Date(ctx.now.getTime() - 90 * DAY_MS));
      if (activity) repositoryActivity = { lastCommitAt: activity.lastCommitAt, commitsLast90Days: activity.commitsSince, truncated: activity.truncated };
    } catch {
      warnings.push({ code: "REPOSITORY_ACTIVITY_UNAVAILABLE", message: "Recent commit activity couldn't be read; the repository-activity signal is unavailable." });
    }
  }
  return { kind: "done", patch: { totalFiles: files.length, commitSha, sdkDependencies: sdkDependencies.slice(0, 50), repositoryActivity }, warnings };
}

// ---------------------------------------------------------------- detecting_flags

async function detectingFlags(deps: StageDeps, ctx: StageContext, cursor: number): Promise<StageOutcome> {
  const repo = await loadRepository(deps, ctx);
  const { source, engine, files } = await scannableFiles(deps, ctx, repo);
  const batch = files.slice(cursor, cursor + deps.config.batchSize);
  const warnings: StageMessage[] = [];
  const byFlag = new Map<string, StateReference[]>();
  const declarationsByFlag = new Map<string, StateDeclaration[]>();
  const relatedByFlag = new Map<string, StateRelation[]>();
  const push = <T>(map: Map<string, T[]>, key: string, item: T) => map.set(key, [...(map.get(key) ?? []), item]);
  let unreadable = 0;
  let malformed = 0;
  const dynamicFiles = new Set<string>();
  let unresolved = 0;
  const forAnalysis: { path: string; content: string }[] = [];
  const coverage: CoverageEntry[] = [];

  for (const file of batch) {
    let content: string | null;
    try {
      content = await source.readFile(file.path);
    } catch (error) {
      wrapSourceError(error);
    }
    if (content === null) {
      unreadable++;
      coverage.push({ path: file.path, language: languageOf(file.path), status: "failed", reason: "unreadable" });
      continue;
    }
    coverage.push({ path: file.path, language: languageOf(file.path, content.slice(0, 120).split("\n")[0]), status: "analyzed", reason: null });
    if (ANALYSIS_INPUT.test(file.path) || isCodeAnalysisFile(file.path)) forAnalysis.push({ path: file.path, content });
    // package.json / tsconfig / stylesheets: input for the code analysis only, not scanned for flags.
    if (!engine.shouldScan(file.path)) continue;
    const result = engine.scanFile(file.path, content);
    unresolved += result.unresolved.length;
    if (result.unresolved.length) dynamicFiles.add(file.path);
    if (result.malformedConfig) malformed++;
    for (const d of result.declarations) {
      push(declarationsByFlag, d.flagKey, {
        sourceFile: d.sourceFile,
        lineNumber: d.lineNumber,
        format: d.format,
        provider: d.provider,
        defaultValue: d.defaultValue,
        codeSnippet: d.codeSnippet,
        inTest: d.inTest,
      });
    }
    for (const r of result.relations) {
      push(relatedByFlag, r.flagKey, { relatedKey: r.relatedKey, kind: r.kind, sourceFile: r.sourceFile, lineNumber: r.lineNumber });
    }
    for (const d of result.detections) {
      const refs = byFlag.get(d.flagKey) ?? [];
      refs.push({
        sourceFile: d.sourceFile,
        lineNumber: d.lineNumber,
        column: d.column,
        codeSnippet: d.codeSnippet,
        language: d.language,
        detectionMethod: d.detectionMethod,
        negated: d.conditionalBehavior.negated,
        conditionalKind: d.conditionalBehavior.kind,
        inTest: d.inTest,
        confidence: d.confidence,
      });
      byFlag.set(d.flagKey, refs);
    }
  }

  // Per-file facts for the unused-code analysis (contents are not stored).
  const { parseFailed, summarized } = await summarizeForAnalysis(deps.store, ctx.organizationId, ctx.scanId, forAnalysis);
  const summaryTypes = new Map(summarized.map((s) => [s.path, s.type]));
  for (const e of coverage) {
    if (parseFailed.includes(e.path)) Object.assign(e, { status: "failed", reason: "parse_error" });
    // Reading a file isn't analysing it: record what the analysis actually did with it.
    else if (e.status === "analyzed") e.depth = depthFor(summaryTypes.get(e.path) ?? null);
  }
  await recordBatchCoverage(deps.store, ctx.organizationId, ctx.scanId, cursor, coverage);

  // arrayUnion de-duplicates identical entries, so re-running a batch is idempotent.
  const keys = [...new Set([...byFlag.keys(), ...declarationsByFlag.keys(), ...relatedByFlag.keys()])];
  await writeInBatches(deps.store, keys, (b, flagKey) => {
    const flagId = flagIdForKey(flagKey);
    const refs = byFlag.get(flagKey) ?? [];
    const declarations = declarationsByFlag.get(flagKey) ?? [];
    const related = relatedByFlag.get(flagKey) ?? [];
    b.set(
      flagStateDoc(ctx.organizationId, ctx.scanId, flagId),
      {
        organizationId: ctx.organizationId,
        scanId: ctx.scanId,
        flagId,
        flagKey,
        ...(refs.length ? { references: arrayUnion(...refs.slice(0, MAX_STATE_REFERENCES)) } : {}),
        ...(declarations.length ? { declarations: arrayUnion(...declarations.slice(0, MAX_STATE_DECLARATIONS)) } : {}),
        ...(related.length ? { related: arrayUnion(...related.slice(0, MAX_STATE_RELATIONS)) } : {}),
        updatedAt: serverTimestamp(),
      } as never,
      { merge: true },
    );
  });

  // Files with dynamic flag keys (arrayUnion: re-running a batch adds nothing; capped).
  if (dynamicFiles.size && ctx.scan.dynamicReferenceFiles.length < MAX_DYNAMIC_FILES) {
    const batch = deps.store.batch();
    batch.update(deps.repos.scans.ref(ctx.organizationId, ctx.scanId), {
      dynamicReferenceFiles: arrayUnion(...[...dynamicFiles].slice(0, MAX_DYNAMIC_FILES - ctx.scan.dynamicReferenceFiles.length)),
    } as never);
    await batch.commit();
  }

  if (unreadable) warnings.push({ code: "UNREADABLE_FILES", message: `${unreadable} file(s) were binary, too large or unreadable and were skipped.` });
  if (unresolved) warnings.push({ code: "DYNAMIC_REFERENCES", message: `${unresolved} flag reference(s) use dynamic keys and could not be resolved.` });
  if (malformed) warnings.push({ code: "MALFORMED_CONFIG", message: `${malformed} configuration file(s) couldn't be parsed and were skipped.` });

  const next = cursor + batch.length;
  if (next < files.length) {
    return { kind: "continue", cursor: next, fraction: next / Math.max(1, files.length), patch: { filesScanned: next, totalFiles: files.length }, warnings };
  }

  // Final batch: include flags previously seen in this repository (so Unused flags are analysed),
  // then sync the flag inventory.
  const states = await allStates(deps, ctx);
  const known = new Set(states.map((s) => s.data.flagId));
  const repoFlags = await listRepositoryFlags(deps, ctx.organizationId, ctx.scan.repositoryId);
  const missing = repoFlags.filter((f) => !known.has(f.id));
  await writeInBatches(deps.store, missing, (b, f) => {
    b.set(flagStateDoc(ctx.organizationId, ctx.scanId, f.id), {
      organizationId: ctx.organizationId,
      scanId: ctx.scanId,
      flagId: f.id,
      flagKey: f.key,
      references: [],
      updatedAt: serverTimestamp(),
    } as never, { merge: true });
  });

  // Detected = referenced in code or declared in configuration (a declared-only flag is still a flag).
  const referenced = states.filter((s) => s.data.references.length > 0 || s.data.declarations.length > 0);
  if (referenced.some((s) => s.data.references.length >= MAX_STATE_REFERENCES)) {
    warnings.push({ code: "REFERENCES_TRUNCATED", message: `Some flags have more than ${MAX_STATE_REFERENCES} references; only the first ${MAX_STATE_REFERENCES} were kept.` });
  }
  await deps.flags.recordObservations(
    ctx.organizationId,
    referenced.map((s) => ({
      key: s.data.flagKey,
      repositoryId: ctx.scan.repositoryId,
      branch: ctx.scan.branch,
      referenceCount: s.data.references.length,
      source: "scan" as const,
    })),
  );
  return { kind: "done", patch: { filesScanned: files.length, totalFiles: files.length, flagsDetected: referenced.length }, warnings };
}

async function listRepositoryFlags(deps: StageDeps, organizationId: string, repositoryId: string) {
  const out: { id: string; key: string }[] = [];
  let cursor: string | null = null;
  do {
    const page = await deps.repos.flags.listFiltered(organizationId, { repositoryId }, "newest", { limit: 100, cursor });
    out.push(...page.items.map((i) => ({ id: i.id, key: i.data.key })));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------- loading_usage_logs

async function loadingUsageLogs(deps: StageDeps, ctx: StageContext): Promise<StageOutcome> {
  const states = await allStates(deps, ctx);
  const usage = await deps.ports.usage.load(ctx.organizationId, states.map((s) => s.data.flagKey), ctx.scan.repositoryId);
  const warnings: StageMessage[] = [];
  if (usage.caseMismatches?.length) {
    warnings.push({
      code: "USAGE_KEY_CASE_MISMATCH",
      message: `Imported usage for ${usage.caseMismatches.length} flag key(s) differs from the scanned key only in letter case (${usage.caseMismatches.slice(0, 5).join(", ")}); it was not matched, because flag keys are case-sensitive.`,
    });
  }
  if (usage.windowDays === 0) {
    return { kind: "done", patch: {}, warnings: [...warnings, { code: "NO_USAGE_DATA", message: "No usage logs have been imported for this repository; classification relies on code signals only." }] };
  }
  await writeInBatches(deps.store, states, (b, s) => {
    b.update(flagStateDoc(ctx.organizationId, ctx.scanId, s.id), {
      usage: { windowDays: usage.windowDays, aggregates: (usage.byFlag.get(s.data.flagKey) ?? []).map((a) => ({ environment: a.environment, evaluations: a.evaluations, enabledEvaluations: a.enabledEvaluations, lastSeenAt: a.lastSeenAt })) },
      updatedAt: serverTimestamp(),
    });
  });
  return { kind: "done", patch: {}, warnings };
}

// ---------------------------------------------------------------- computing_metrics

function toSnapshot(result: HealthResult): HealthSnapshot {
  return JSON.parse(JSON.stringify(result)) as HealthSnapshot;
}

async function computingMetrics(deps: StageDeps, ctx: StageContext): Promise<StageOutcome> {
  const repo = await loadRepository(deps, ctx);
  const analysisNow = ctx.now;
  const config = await deps.ports.analysisConfigFor(ctx.organizationId);
  const states = await allStates(deps, ctx);
  const flags = await deps.repos.flags.getMany(ctx.organizationId, states.map((s) => s.data.flagId));
  const warnings: StageMessage[] = [];
  const updates: { id: string; result: HealthSnapshot }[] = [];

  for (const state of states) {
    const flag = flags.get(state.data.flagId);
    if (!flag) {
      warnings.push({ code: "FLAG_MISSING", message: `Flag ${state.data.flagKey} was not found and was skipped.` });
      continue;
    }
    const signals = buildFlagSignals({
      flag: flag.data,
      scan: {
        scannedAt: ctx.now,
        references: state.data.references.map((r) => ({
          detection: {
            flagKey: state.data.flagKey,
            sourceFile: r.sourceFile,
            lineNumber: r.lineNumber,
            codeSnippet: r.codeSnippet,
            conditionalBehavior: { kind: r.conditionalKind as never, negated: r.negated, hasElse: false },
            inTest: r.inTest,
          },
          repositoryId: ctx.scan.repositoryId,
          branch: ctx.scan.branch,
        })),
        trackedBranches: [repo.data.defaultBranch, ...repo.data.trackedBranches],
        defaultBranches: [repo.data.defaultBranch],
        declarations: state.data.declarations.map((d) => ({ sourceFile: d.sourceFile, lineNumber: d.lineNumber, provider: d.provider, defaultValue: d.defaultValue })),
        dynamicReferenceFiles: ctx.scan.dynamicReferenceFiles.length,
      },
      usage: state.data.usage ? { windowDays: state.data.usage.windowDays, aggregates: state.data.usage.aggregates } : null,
      repository: ctx.scan.repositoryActivity
        ? {
          lastCommitAt: ctx.scan.repositoryActivity.lastCommitAt,
          commitsLast90Days: ctx.scan.repositoryActivity.commitsLast90Days,
          archived: repo.data.status === "archived",
        }
        : null,
    });
    updates.push({ id: state.id, result: toSnapshot(analyzeFlag(signals, { now: analysisNow, config })) });
  }
  await writeInBatches(deps.store, updates, (b, u) => {
    b.update(flagStateDoc(ctx.organizationId, ctx.scanId, u.id), { result: u.result, updatedAt: serverTimestamp() });
  });

  // Unused-code findings (JavaScript/TypeScript), recorded here so ai_enrichment can explain them.
  // A failure keeps the flag analysis.
  let codeAnalysis: Scan["codeAnalysis"] = null;
  try {
    codeAnalysis = await recordCodeFindings(deps.store, deps.repos, ctx.organizationId, { ...ctx.scan, id: ctx.scanId }, repo);
    if (codeAnalysis.modules && codeAnalysis.limitations.length) {
      // Cross-file reference analysis ran (imports, exports, HTML script refs), but certain patterns
      // — dynamic loading, unresolved aliases, unanalysed template files — prevent confident deletion
      // proposals for the affected findings. Static evidence is kept; only those findings are review-only.
      warnings.push({
        code: "CODE_ANALYSIS_LIMITED",
        message: `Cross-file reference analysis ran successfully, but some findings are marked review-only because the analysis can't rule out dynamic references: ${codeAnalysis.limitations.join(" ")}`.slice(0, 1000),
      });
    }
  } catch (error) {
    warnings.push({ code: "CODE_ANALYSIS_FAILED", message: `Unused-code analysis failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); feature-flag findings were kept.` });
  }
  return { kind: "done", patch: { codeAnalysis }, warnings };
}

// ---------------------------------------------------------------- ai_enrichment

/** Flags worth an AI opinion: the ones that become findings. */
const AI_ELIGIBLE = new Set(["possibly_stale", "abandoned", "unused", "high_risk"]);

/**
 * Advisory AI analysis, in small resumable batches. Flags already analysed in
 * this scan (success or failure) are skipped, so retries never pay twice.
 * Failures never fail the scan: findings keep the deterministic result.
 */
async function aiEnrichment(deps: StageDeps, ctx: StageContext, cursor: number): Promise<StageOutcome> {
  const status = await deps.ports.ai.status(ctx.organizationId);
  if (status !== "enabled") {
    // Say exactly why and what to set (variable names only, never values).
    const diagnosis = deps.ports.ai.diagnose ? await deps.ports.ai.diagnose(ctx.organizationId) : null;
    const warning = (diagnosis && aiWarningFor(diagnosis)) ?? {
      code: status === "disabled" ? "AI_DISABLED" : "AI_UNAVAILABLE",
      message: status === "disabled" ? "AI explanations are turned off for this organization; deterministic findings were kept." : `AI explanations are turned on, but no AI provider is configured (set ${AI_ENV.apiKey}); deterministic findings were kept.`,
    };
    return { kind: "done", patch: { aiSummary: emptySummary(status, warning.message, ctx.now) }, degraded: status === "unavailable", warnings: [warning] };
  }

  const options = await deps.ports.ai.options(ctx.organizationId);
  const tokenBudget = options.maxTokensPerScan ?? null;
  const eligible = (await allStates(deps, ctx)).filter((s) => s.data.result && AI_ELIGIBLE.has(s.data.result.classification));
  const analysed = eligible.filter((s) => s.data.aiAnalysis);
  const pending = eligible.filter((s) => !s.data.aiAnalysis).sort((a, b) => b.data.result!.score - a.data.result!.score || a.data.flagKey.localeCompare(b.data.flagKey));
  const budget = Math.max(0, options.maxFlagsPerScan - analysed.length);
  // The token budget is checked before each batch (a batch already sent may overshoot it slightly).
  const withinTokens = tokenBudget === null || tokensOf(analysed) < tokenBudget;
  const batch = withinTokens ? pending.slice(0, Math.min(deps.config.aiBatchSize, budget)) : [];

  if (batch.length) {
    const repo = await loadRepository(deps, ctx);
    const items = batch.map((s) => ({
      flagKey: s.data.flagKey,
      context: buildAiContext({
        result: s.data.result!,
        references: s.data.references,
        usage: s.data.usage,
        repositoryArchived: repo.data.status === "archived",
        redactCode: options.redactCode,
        now: ctx.now,
      }),
    }));
    const outcomes = await deps.ports.ai.analyze(ctx.organizationId, items, { correlationId: ctx.scan.correlationId });
    await writeInBatches(deps.store, batch, (b, s) => {
      const outcome = outcomes.get(s.data.flagKey);
      const stored = toStoredAiResult(
        outcome ?? {
          status: "failed",
          error: { kind: "provider_error", message: "No AI result was returned for this flag." },
          metadata: { provider: "unknown", model: "unknown", promptVersion: AI_PROMPT_VERSION, attempts: 0, latencyMs: 0, inputTokens: null, outputTokens: null, analyzedAt: ctx.now },
        },
        s.data.result!,
      );
      b.update(flagStateDoc(ctx.organizationId, ctx.scanId, s.id), { ...stored, updatedAt: serverTimestamp() });
    });
    const done = analysed.length + batch.length;
    const target = Math.min(eligible.length, options.maxFlagsPerScan);
    // The next step re-checks the token budget before sending more.
    if (done < target) return { kind: "continue", cursor: cursor + batch.length, fraction: done / target, patch: {}, warnings: [] };
  }

  // What is stored now (also correct after resumes).
  const states = await allStates(deps, ctx);
  const final = states.filter((s) => s.data.aiAnalysis);
  const flagTokens = tokensOf(final);

  // Then every unused-code finding of this scan (advisory explanations, resumable batches).
  const code = deps.ports.codeAi
    ? await explainCodeFindingsBatch(deps.store, deps.repos, deps.ports.codeAi, ctx.organizationId, ctx.scanId, {
        batchSize: deps.config.aiBatchSize,
        now: ctx.now,
        since: ctx.scan.createdAt,
        tokenBudget: tokenBudget === null ? null : tokenBudget - flagTokens,
      })
    : null;
  if (code?.more) return { kind: "continue", cursor: cursor + 1, fraction: 0.9, patch: {}, warnings: [] };

  // Then one repository-level summary, in its own step so it is stored before the stage finishes.
  if (!ctx.scan.aiSummary && deps.ports.ai.summarizeScan) {
    const spent = flagTokens + (code?.tokensSpent ?? 0);
    const aiSummary = await summarizeScanStep(deps, ctx, states, { spent, tokenBudget, maxInputTokens: options.maxInputTokens ?? null });
    return { kind: "continue", cursor: cursor + 1, fraction: 0.97, patch: { aiSummary }, warnings: [] };
  }

  // Finished.
  const failed = final.filter((s) => s.data.aiAnalysis!.status === "failed");
  const succeeded = final.length - failed.length;
  const skipped = Math.max(0, eligible.length - final.length);
  const tokensUsedUp = tokenBudget !== null && flagTokens >= tokenBudget;
  const warnings: StageMessage[] = [];
  if (skipped) {
    warnings.push(
      tokensUsedUp
        ? { code: "AI_TOKEN_BUDGET", message: `${skipped} flag(s) weren't sent to the AI: this scan used its token budget (AI_MAX_TOKENS_PER_SCAN = ${tokenBudget}). They use deterministic explanations only.` }
        : { code: "AI_BUDGET_LIMIT", message: `${skipped} flag(s) exceeded the per-scan AI limit (${options.maxFlagsPerScan}) and use deterministic explanations only.` },
    );
  }
  if (failed.length) {
    const kinds = [...new Set(failed.map((s) => s.data.aiAnalysis!.error?.kind ?? "provider_error"))].join(", ");
    warnings.push({
      code: succeeded ? "AI_PARTIAL_FAILURE" : "AI_FAILED",
      message: `AI analysis failed for ${failed.length} of ${final.length} flag(s) (${kinds}); deterministic findings were kept.`,
    });
  }
  if (code?.skipped) {
    warnings.push(
      code.budgetExhausted
        ? { code: "AI_TOKEN_BUDGET", message: `${code.skipped} unused-code finding(s) have no AI summary: this scan used its token budget (AI_MAX_TOKENS_PER_SCAN = ${tokenBudget}).` }
        : { code: "AI_CODE_BUDGET_LIMIT", message: `${code.skipped} unused-code finding(s) exceeded the per-scan AI limit and have no AI summary.` },
    );
  }
  if (code?.failed) warnings.push({ code: "AI_CODE_FAILED", message: `AI explanations failed for ${code.failed} of ${code.explained} unused-code finding(s); static-analysis results were kept.` });
  const summary = ctx.scan.aiSummary;
  if (summary?.status === "failed") warnings.push({ code: "AI_SUMMARY_FAILED", message: `${summary.reason ?? "The repository summary failed."} Findings and the CSV report are unaffected.` });
  if (summary?.status === "skipped" && summary.reason) warnings.push({ code: "AI_SUMMARY_SKIPPED", message: summary.reason });
  if (final.length) {
    const sample = final[0]!.data.aiAnalysis!;
    const batchWriter = deps.store.batch();
    stageAuditLog(deps.store, batchWriter, {
      organizationId: ctx.organizationId,
      action: "ai.analysis_completed",
      actorUid: "system:scan-worker",
      target: { type: "scan", id: ctx.scanId },
      metadata: { provider: sample.provider, model: sample.model, promptVersion: sample.promptVersion, succeeded, failed: failed.length, skipped, correlationId: ctx.scan.correlationId },
    });
    await batchWriter.commit();
  }
  return { kind: "done", patch: {}, warnings, degraded: final.length > 0 && succeeded === 0 };
}

/** Tokens reported by the provider for stored flag analyses (unreported usage counts as 0). */
function tokensOf(states: readonly Snapshot<FlagState>[]): number {
  return states.reduce((n, s) => n + (s.data.aiAnalysis?.inputTokens ?? 0) + (s.data.aiAnalysis?.outputTokens ?? 0), 0);
}

/**
 * The repository-level summary, from what this scan persisted: flag results
 * and unused-code findings. Never throws on AI failure (the reason is stored).
 */
async function summarizeScanStep(
  deps: StageDeps,
  ctx: StageContext,
  states: readonly Snapshot<FlagState>[],
  limits: { spent: number; tokenBudget: number | null; maxInputTokens: number | null },
): Promise<ScanAiSummary> {
  const codeFindings = (await deps.repos.codeFindings.listAll(ctx.organizationId, { equals: { scanId: ctx.scanId }, sort: { field: "confidence", direction: "desc" } }, 5000)).items;
  const built = buildScanSummaryContext({
    scan: ctx.scan,
    codeFindings,
    flags: states.flatMap((s) => (s.data.result ? [s.data.result] : [])),
    maxInputTokens: limits.maxInputTokens ?? DEFAULT_AI_CONFIG.maxInputTokens,
  });
  let summary: ScanAiSummary;
  if (built.totals.codeFindings === 0 && built.totals.flagFindings === 0) {
    summary = emptySummary("skipped", "Nothing to summarise: this scan produced no findings.", ctx.now);
  } else {
    const estimate = estimateTokens(SCAN_SUMMARY_SYSTEM_PROMPT) + estimateTokens(JSON.stringify(built.context)) + SCAN_SUMMARY_MAX_OUTPUT_TOKENS;
    if (limits.tokenBudget !== null && limits.spent + estimate > limits.tokenBudget) {
      summary = emptySummary(
        "skipped",
        `No repository summary: finding explanations used ${limits.spent} of this scan's ${limits.tokenBudget} AI tokens (AI_MAX_TOKENS_PER_SCAN), and the summary needs about ${estimate}.`,
        ctx.now,
      );
    } else {
      const outcome = await deps.ports.ai.summarizeScan!(ctx.organizationId, built.context, { correlationId: ctx.scan.correlationId });
      summary = toStoredScanSummary(outcome, built, ctx.now);
    }
  }
  const batch = deps.store.batch();
  stageAuditLog(deps.store, batch, {
    organizationId: ctx.organizationId,
    action: "ai.scan_summary_generated",
    actorUid: "system:scan-worker",
    target: { type: "scan", id: ctx.scanId },
    metadata: {
      status: summary.status,
      provider: summary.provider,
      model: summary.model,
      sentCodeFindings: summary.basis?.sentCodeFindings ?? 0,
      sentFlagFindings: summary.basis?.sentFlagFindings ?? 0,
      droppedReferences: summary.droppedReferences,
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      correlationId: ctx.scan.correlationId,
    },
  });
  await batch.commit();
  return summary;
}

// ---------------------------------------------------------------- generating_findings

/** Classification and risk counts over every analysed flag in the scan. */
export function summarizeScan(results: readonly HealthSnapshot[], cleanupOpportunities: number): ScanSummary {
  const byClassification = Object.fromEntries(HEALTH_CLASSIFICATIONS.map((c) => [c, 0])) as ScanSummary["byClassification"];
  const byRisk = Object.fromEntries(RISK_LEVELS.map((r) => [r, 0])) as ScanSummary["byRisk"];
  for (const r of results) {
    byClassification[r.classification]++;
    byRisk[r.riskLevel]++;
  }
  return { flags: results.length, byClassification, byRisk, cleanupOpportunities };
}

async function generatingFindings(deps: StageDeps, ctx: StageContext): Promise<StageOutcome> {
  const states = (await allStates(deps, ctx)).filter((s) => s.data.result);
  const drafts = states
    .map((s) =>
      healthToFindingDraft(s.data.result as unknown as HealthResult, {
        repositoryId: ctx.scan.repositoryId,
        branch: ctx.scan.branch,
        scanId: ctx.scanId,
        references: s.data.references,
        usage: s.data.usage,
        detectedAt: ctx.now,
        aiSummary: s.data.aiSummary,
        aiAnalysis: s.data.aiAnalysis,
      }),
    )
    .filter((d) => d !== null);
  // Deterministic finding ids make this idempotent on retry.
  await deps.findings.recordDrafts(ctx.organizationId, drafts);
  await deps.flags.recordHealth(
    ctx.organizationId,
    states.map((s) => {
      const result = s.data.result!;
      return {
        flagKey: s.data.flagKey,
        healthClassification: result.classification,
        score: result.score,
        risk: result.riskLevel,
        confidence: result.confidence,
        languages: [...new Set(s.data.references.map((r) => r.language))].sort(),
        detectionMethods: [...new Set(s.data.references.map((r) => r.detectionMethod))].sort(),
        evaluationCount: s.data.usage?.aggregates.reduce((n, a) => n + a.evaluations, 0) ?? 0,
        scanId: ctx.scanId,
      };
    }),
  );
  const summary = summarizeScan(
    states.map((s) => s.data.result!),
    drafts.filter((d) => d.healthClassification && CLEANUP_ELIGIBLE.includes(d.healthClassification)).length,
  );
  await deps.store.runTransaction(async (tx) => {
    const repo = await deps.repos.repositories.get(ctx.organizationId, ctx.scan.repositoryId, tx);
    if (!repo) return;
    tx.update(deps.repos.repositories.ref(ctx.organizationId, ctx.scan.repositoryId), {
      lastScanId: ctx.scanId,
      lastScanAt: serverTimestamp(),
      flagCount: states.filter((s) => s.data.references.length > 0).length,
      openFindingCount: drafts.length,
      updatedAt: serverTimestamp(),
    });
  });
  // Coverage: never claim more than the scan analysed.
  const warnings: StageMessage[] = [];
  const coverage = await loadCoverageSummary(deps.store, ctx.organizationId, ctx.scanId);
  if (!coverage.complete) {
    warnings.push({
      code: "PARTIAL_COVERAGE",
      message: `Partial scan: ${coverage.analyzed} of ${coverage.eligible} eligible file(s) analyzed${coverage.failed ? `, ${coverage.failed} failed` : ""}${coverage.listingTruncated ? "; GitHub returned an incomplete file list" : ""}. Results don't cover the whole repository.`,
    });
  }

  // The scan's CSV report, generated from what the scan persisted. A failure is reported, not fatal.
  let report: Scan["report"] = null;
  if (deps.ports.reports) {
    try {
      // The scan as it will finish (the worker's rule: any degraded stage → partially_completed), with this stage's warnings.
      const status = ctx.scan.degradedStages.length || !coverage.complete ? "partially_completed" : "completed";
      const scan = {
        ...ctx.scan,
        status,
        completedAt: ctx.now,
        findingsGenerated: drafts.length,
        summary,
        coverage,
        warnings: [...ctx.scan.warnings, ...warnings.map((w) => ({ ...w, stage: "generating_findings" as const, at: ctx.now }))],
      } satisfies Scan;
      report = await storeScanReport(deps.ports.reports, ctx.organizationId, ctx.scanId, await buildScanReport(deps.store, deps.repos, ctx.organizationId, ctx.scanId, scan), ctx.now, status);
    } catch (error) {
      warnings.push({ code: "REPORT_FAILED", message: reportFailureMessage(error) });
    }
  }
  return { kind: "done", patch: { findingsGenerated: drafts.length, summary, coverage, ...(report ? { report } : {}) }, warnings, degraded: !coverage.complete };
}

export async function runStage(stage: WorkStage, deps: StageDeps, ctx: StageContext, cursor: number): Promise<StageOutcome> {
  switch (stage) {
    case "fetching_repository":
      return fetchingRepository(deps, ctx);
    case "detecting_flags":
      return detectingFlags(deps, ctx, cursor);
    case "loading_usage_logs":
      return loadingUsageLogs(deps, ctx);
    case "computing_metrics":
      return computingMetrics(deps, ctx);
    case "ai_enrichment":
      return aiEnrichment(deps, ctx, cursor);
    case "generating_findings":
      return generatingFindings(deps, ctx);
  }
}

/**
 * The REPORT_FAILED warning. A missing bucket is a setup problem (Cloud Storage
 * was never enabled for the project, or the bucket variable names another
 * one), so it says how to fix it instead of echoing Google's message.
 */
export function reportFailureMessage(error: unknown): string {
  if (isMissingBucketError(error)) {
    return "The CSV report couldn't be cached: REPORT_STORAGE=firebase is set, but the Cloud Storage bucket (FIREBASE_STORAGE_BUCKET, or NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET) doesn't exist. Set REPORT_STORAGE=none (nothing else needs Storage) or enable Storage. The report is generated on download instead.";
  }
  return `The CSV report couldn't be stored (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); it is generated on download instead.`;
}
