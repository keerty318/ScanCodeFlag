import { analyzeRepository, CODE_FINDING_KINDS, type CodeFindingDraft } from "@/domain/code-analysis/cross-file";
import { summarizeFile } from "@/domain/code-analysis/analyzers";
import { CODE_ANALYSIS_VERSION, isCodeAnalysisFile, type FileSummary } from "@/domain/code-analysis/summary";
import { codeFindingIdFor } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, writeInBatches, type DataStore, type Snapshot } from "@/domain/data/store";
import type { CodeFinding, Repository, Scan } from "@/domain/models";
import { languageFor } from "@/domain/patches/typescript-ast";
import {
  CODE_PATHS_PER_CHUNK,
  MAX_CODE_PATHS,
  codeFileDoc,
  codeFilesCollection,
  codePathsCollection,
} from "@/domain/scans/artifacts";
import { docRef } from "@/domain/data/store";
import { toCodeAiSummary } from "@/domain/ai/code-explanations";
import type { CodeExplainer } from "@/domain/services/code-cleanup-service";

/**
 * Unused-code analysis inside the scan pipeline (JavaScript/TypeScript).
 *   fetching_repository  → recordCodePaths: which code files exist on the branch
 *   detecting_flags      → summarizeForAnalysis: per-file facts while each file is read once
 *   generating_findings  → recordCodeFindings: cross-file pass, then upsert codeFindings
 * Repository contents are only read, never written; file contents aren't stored.
 */

const MAX_SUMMARY_BYTES = 512 * 1024;
const RELEVANT_PATH = /\.([cm]?[jt]sx?|json|vue|svelte|astro|mdx|marko|hbs|ejs|erb|php|twig|liquid|pug|pyi?|html?|css|scss|sass|less|styl|ya?ml|toml|cfg|ini)$/i;

export async function recordCodePaths(store: DataStore, organizationId: string, scanId: string, paths: readonly string[], listingTruncated: boolean) {
  const relevant = paths.filter((p) => RELEVANT_PATH.test(p));
  const kept = relevant.slice(0, MAX_CODE_PATHS);
  const truncated = listingTruncated || relevant.length > kept.length;
  const chunks: string[][] = [];
  for (let i = 0; i < kept.length; i += CODE_PATHS_PER_CHUNK) chunks.push(kept.slice(i, i + CODE_PATHS_PER_CHUNK));
  if (!chunks.length) chunks.push([]);
  await writeInBatches(store, chunks.map((paths, index) => ({ paths, index })), (b, c) => {
    b.set(docRef(codePathsCollection(organizationId, scanId), `chunk-${c.index}`), {
      organizationId,
      scanId,
      index: c.index,
      paths: c.paths,
      truncated,
      updatedAt: serverTimestamp(),
    } as never);
  });
}

/** Summaries for the files of one detection batch (summaries are idempotent per path). */
export async function summarizeForAnalysis(store: DataStore, organizationId: string, scanId: string, files: readonly { path: string; content: string }[]): Promise<{ parseFailed: string[]; summarized: { path: string; type: string }[] }> {
  const rows = files
    .filter((f) => f.content.length <= MAX_SUMMARY_BYTES)
    .map((f) => ({ path: f.path, summary: summarizeFile(f.path, f.content) }));
  await writeInBatches(store, rows, (b, r) => {
    b.set(codeFileDoc(organizationId, scanId, r.path), { organizationId, scanId, path: r.path, summary: JSON.parse(JSON.stringify(r.summary)), updatedAt: serverTimestamp() } as never);
  });
  return { parseFailed: rows.filter((r) => r.summary.type !== "text" && !r.summary.parseOk).map((r) => r.path), summarized: rows.map((r) => ({ path: r.path, type: r.summary.type })) };
}

export interface CodeAnalysisSummary {
  version: string;
  modules: number;
  analysed: number;
  findings: number;
  actionable: number;
  byKind: Record<string, number>;
  /** Analysed source files per language. */
  byLanguage: Record<string, number>;
  limitations: string[];
}

function toDoc(
  organizationId: string,
  repo: Snapshot<Repository>,
  scan: Scan & { id: string },
  draft: CodeFindingDraft,
  previous: CodeFinding | undefined,
): Omit<CodeFinding, "createdAt" | "updatedAt"> {
  // A person's rejection or an accepted cleanup in progress survives rescans.
  const status = previous?.status === "rejected" || previous?.status === "accepted" ? previous.status : "open";
  return {
    organizationId,
    repositoryId: repo.id,
    repositoryFullName: repo.data.fullName,
    scanId: scan.id,
    branch: scan.branch,
    commitSha: scan.commitSha,
    identity: draft.identity.slice(0, 800),
    kind: draft.kind,
    filePath: draft.filePath,
    symbol: draft.symbol,
    startLine: draft.startLine,
    endLine: Math.max(draft.endLine, draft.startLine),
    language: (draft.language ?? languageFor(draft.filePath)).slice(0, 20),
    evidence: draft.evidence,
    confidence: draft.confidence,
    actionable: draft.actionable,
    proposedAction: draft.proposedAction,
    reviewOnlyReason: draft.reviewOnlyReason?.slice(0, 500) ?? null,
    reasons: draft.reasons.slice(0, 10).map((r) => ({ code: r.code.slice(0, 40), message: r.message.slice(0, 500) })),
    risks: draft.risks.slice(0, 10).map((r) => r.slice(0, 300)),
    related: draft.related.slice(0, 20).map((r) => ({ path: r.path.slice(0, 500), line: r.line, note: r.note.slice(0, 200) })),
    symbolKind: draft.symbolKind?.slice(0, 20) ?? null,
    rule: (draft.rule ?? "javascript.unknown").slice(0, 80),
    usageStatus: draft.usageStatus ?? "potentially_unused",
    isReferenced: draft.isReferenced ?? "false",
    isUsed: draft.isUsed ?? null,
    referenceCount: draft.referenceCount ?? null,
    limitations: (draft.limitations ?? []).slice(0, 10).map((l) => l.slice(0, 400)),
    checked: (draft.checked ?? []).slice(0, 12).map((c) => c.slice(0, 300)),
    deletionRisk: draft.deletionRisk ?? "high",
    snippet: draft.snippet.slice(0, 2000),
    status,
    statusChangedBy: status === "open" ? null : (previous?.statusChangedBy ?? null),
    statusChangedAt: status === "open" ? null : (previous?.statusChangedAt ?? null),
    rejectionReason: status === "rejected" ? (previous?.rejectionReason ?? null) : null,
    resolution: null,
    aiSummary: previous && previous.snippet === draft.snippet ? previous.aiSummary : null,
    analysisVersion: CODE_ANALYSIS_VERSION,
  };
}

/**
 * Cross-file pass over the scan's summaries, then upserts codeFindings for
 * this repository branch. Findings no longer detected are resolved
 * ("not_detected"); rejections are kept.
 */
export async function recordCodeFindings(
  store: DataStore,
  repos: Repositories,
  organizationId: string,
  scan: Scan & { id: string },
  repo: Snapshot<Repository>,
): Promise<CodeAnalysisSummary> {
  const files = await store.query(codeFilesCollection(organizationId, scan.id));
  const chunks = (await store.query(codePathsCollection(organizationId, scan.id))).sort((a, b) => a.data.index - b.data.index);
  const summaries: FileSummary[] = files.map((f) => f.data.summary);
  const allPaths = chunks.flatMap((c) => c.data.paths);
  const listingTruncated = chunks.some((c) => c.data.truncated);
  const result = analyzeRepository({ summaries, allPaths: allPaths.length ? allPaths : summaries.map((s) => s.path), listingTruncated });

  const existing = await repos.codeFindings.allForBranch(organizationId, repo.id, scan.branch);
  const previous = new Map(existing.map((e) => [e.id, e.data]));
  const seen = new Set<string>();
  const docs = result.findings.map((draft) => {
    const id = codeFindingIdFor(repo.id, scan.branch, draft.identity);
    seen.add(id);
    return { id, data: toDoc(organizationId, repo, scan, draft, previous.get(id)), isNew: !previous.has(id) };
  });
  await writeInBatches(store, docs, (b, d) => {
    b.set(repos.codeFindings.ref(organizationId, d.id), {
      ...d.data,
      ...(d.isNew ? { createdAt: serverTimestamp() } : {}),
      updatedAt: serverTimestamp(),
    } as never, { merge: true });
  });
  const gone = existing.filter((e) => !seen.has(e.id) && (e.data.status === "open" || e.data.status === "accepted"));
  await writeInBatches(store, gone, (b, e) => {
    b.update(repos.codeFindings.ref(organizationId, e.id), {
      status: "resolved",
      resolution: "not_detected",
      statusChangedBy: "system:scan-worker",
      statusChangedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const byKind = Object.fromEntries(CODE_FINDING_KINDS.map((k) => [k, result.findings.filter((f) => f.kind === k).length]));
  const summary: CodeAnalysisSummary = {
    version: result.version,
    modules: result.stats.modules,
    analysed: result.stats.analysed,
    findings: result.findings.length,
    actionable: result.findings.filter((f) => f.actionable).length,
    byKind,
    byLanguage: result.stats.byLanguage,
    limitations: result.limitations.slice(0, 10).map((l) => l.slice(0, 400)),
  };
  const batch = store.batch();
  stageAuditLog(store, batch, {
    organizationId,
    action: "code_findings.recorded",
    actorUid: "system:scan-worker",
    target: { type: "scan", id: scan.id },
    metadata: { findings: summary.findings, actionable: summary.actionable, resolved: gone.length, modules: summary.modules },
  });
  await batch.commit();
  return summary;
}

export { isCodeAnalysisFile };

/**
 * AI explanations for this scan's unused-code findings, one resumable batch per
 * call (ai_enrichment). Findings that already have an explanation (kept from an
 * earlier scan when the code is unchanged) aren't re-sent. Advisory only.
 */
export async function explainCodeFindingsBatch(
  store: DataStore,
  repos: Repositories,
  explainer: CodeExplainer,
  organizationId: string,
  scanId: string,
  options: {
    batchSize: number;
    now: Date;
    since?: Date;
    /** Tokens these explanations may still spend in this scan (null = unlimited); checked before each batch. */
    tokenBudget?: number | null;
  },
): Promise<{ more: boolean; explained: number; failed: number; skipped: number; tokensSpent: number; budgetExhausted: boolean }> {
  if ((await explainer.status(organizationId)) !== "enabled") return { more: false, explained: 0, failed: 0, skipped: 0, tokensSpent: 0, budgetExhausted: false };
  const max = (await explainer.maxPerScan?.(organizationId)) ?? 100;
  const all = (await repos.codeFindings.listAll(organizationId, { equals: { scanId }, sort: { field: "confidence", direction: "desc" } }, 5000)).items.filter(
    (f) => f.data.status !== "resolved",
  );
  const since = options.since?.getTime() ?? 0;
  const thisScan = all.filter((f) => f.data.aiSummary && f.data.aiSummary.generatedAt.getTime() >= since);
  const pending = all.filter((f) => !f.data.aiSummary);
  const tokenBudget = options.tokenBudget ?? null;
  const budgetExhausted = tokenBudget !== null && tokensOf(thisScan) >= tokenBudget;
  const batch = budgetExhausted ? [] : pending.slice(0, Math.max(0, Math.min(options.batchSize, max - thisScan.length)));
  if (batch.length) {
    const outcomes = await Promise.all(batch.map((f) => explainer.explain(organizationId, f.data)));
    const writes = store.batch();
    batch.forEach((f, i) => {
      writes.update(repos.codeFindings.ref(organizationId, f.id), { aiSummary: toCodeAiSummary(outcomes[i]!, f.data, options.now), updatedAt: serverTimestamp() });
    });
    stageAuditLog(store, writes, {
      organizationId,
      action: "code_finding.explained",
      actorUid: "system:scan-worker",
      target: { type: "scan", id: scanId },
      metadata: { explained: batch.length, failed: outcomes.filter((o) => o.status === "failed").length },
    });
    await writes.commit();
  }
  const remaining = pending.length - batch.length;
  const budgetLeft = max - thisScan.length - batch.length;
  // After a batch, the next call re-checks the token budget before sending more.
  const more = batch.length > 0 && remaining > 0 && budgetLeft > 0;
  const explainedNow = (await repos.codeFindings.listAll(organizationId, { equals: { scanId }, sort: { field: "confidence", direction: "desc" } }, 5000)).items.filter(
    (f) => f.data.aiSummary && f.data.aiSummary.generatedAt.getTime() >= since,
  );
  return {
    more,
    explained: explainedNow.length,
    failed: explainedNow.filter((f) => f.data.aiSummary!.status === "failed").length,
    skipped: more ? 0 : Math.max(0, remaining),
    tokensSpent: tokensOf(explainedNow),
    budgetExhausted,
  };
}

/** Tokens reported by the provider for stored explanations (unreported usage counts as 0). */
function tokensOf(findings: readonly { data: CodeFinding }[]): number {
  return findings.reduce((n, f) => n + (f.data.aiSummary?.inputTokens ?? 0) + (f.data.aiSummary?.outputTokens ?? 0), 0);
}
