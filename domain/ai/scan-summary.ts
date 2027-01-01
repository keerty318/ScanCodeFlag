import type { AiScanContext, AiScanOutcome } from "@/domain/ai/types";
import { estimateTokens, SCAN_SUMMARY_SYSTEM_PROMPT } from "@/domain/ai/service";
import { flagIdForKey } from "@/domain/data/ids";
import { CODE_FINDING_KIND_LABELS, type CodeFinding } from "@/domain/models/code-finding";
import type { Scan, ScanAiSummary } from "@/domain/models/scan";
import type { HealthSnapshot } from "@/domain/scans/artifacts";
import { redactDeep } from "@/domain/security/redact";

/**
 * The repository-level summary: what the AI receives (persisted results of one
 * scan, no source code) and how its answer is stored. Findings get short refs
 * ("c1", "f1"); a cited ref that wasn't in the input is dropped, so the stored
 * summary only ever points at findings the analysis produced.
 */

export const MAX_SUMMARY_CODE_FINDINGS = 40;
export const MAX_SUMMARY_FLAG_FINDINGS = 20;

export interface SummaryRef {
  kind: "code_finding" | "flag";
  id: string;
  label: string;
}

export interface ScanSummaryInput {
  scan: Pick<Scan, "coverage" | "codeAnalysis" | "warnings">;
  codeFindings: readonly { id: string; data: CodeFinding }[];
  /** Every analysed flag of the scan; those with a finding-worthy classification are listed. */
  flags: readonly HealthSnapshot[];
  /** Input-token limit of one request (the context is trimmed to fit, findings are never cut mid-way). */
  maxInputTokens: number;
}

const FLAG_FINDING_CLASSES = new Set(["possibly_stale", "abandoned", "unused", "high_risk"]);
const clip = (s: string | null, max: number) => (s && s.length > max ? `${s.slice(0, max - 1)}…` : s);

function codeLabel(f: CodeFinding): string {
  return `${CODE_FINDING_KIND_LABELS[f.kind]}${f.symbol ? ` ${f.symbol}` : ""} in ${f.filePath}:${f.startLine}`.slice(0, 300);
}

/** Strong evidence (deletion may be proposed) first, then by confidence; flags by score. */
export function buildScanSummaryContext(input: ScanSummaryInput): { context: AiScanContext; refs: Map<string, SummaryRef>; totals: { codeFindings: number; flagFindings: number } } {
  const code = input.codeFindings
    .filter((f) => f.data.status !== "resolved")
    .sort((a, b) => Number(b.data.actionable) - Number(a.data.actionable) || b.data.confidence - a.data.confidence || a.data.filePath.localeCompare(b.data.filePath));
  const flags = input.flags
    .filter((r) => FLAG_FINDING_CLASSES.has(r.classification))
    .sort((a, b) => b.score - a.score || a.flagKey.localeCompare(b.flagKey));

  const refs = new Map<string, SummaryRef>();
  const codeItems = code.slice(0, MAX_SUMMARY_CODE_FINDINGS).map((f, i) => {
    const ref = `c${i + 1}`;
    refs.set(ref, { kind: "code_finding", id: f.id, label: codeLabel(f.data) });
    const d = f.data;
    return {
      ref,
      kind: CODE_FINDING_KIND_LABELS[d.kind],
      filePath: d.filePath,
      symbol: d.symbol,
      lines: d.endLine > d.startLine ? `${d.startLine}-${d.endLine}` : String(d.startLine),
      confidence: d.confidence,
      reviewOnly: !d.actionable,
      reviewOnlyReason: clip(d.reviewOnlyReason, 300),
      deletionRisk: d.deletionRisk,
      evidence: clip(d.evidence, 400) ?? "",
      reasons: d.reasons.slice(0, 3).map((r) => clip(r.message, 200) ?? ""),
    };
  });
  const flagItems = flags.slice(0, MAX_SUMMARY_FLAG_FINDINGS).map((r, i) => {
    const ref = `f${i + 1}`;
    refs.set(ref, { kind: "flag", id: flagIdForKey(r.flagKey), label: `Flag ${r.flagKey}`.slice(0, 300) });
    return {
      ref,
      flagKey: r.flagKey,
      classification: r.classification,
      score: r.score,
      confidence: r.confidence,
      riskLevel: r.riskLevel,
      recommendedAction: r.recommendedAction,
      automaticCleanupSafe: r.automaticCleanupSafe,
      reasonCodes: r.reasonCodes.slice(0, 8),
      safetyBlockers: r.safetyBlockers.slice(0, 5),
    };
  });

  const byClassification: Record<string, number> = {};
  for (const r of input.flags) byClassification[r.classification] = (byClassification[r.classification] ?? 0) + 1;
  const { coverage, codeAnalysis } = input.scan;
  const context: AiScanContext = {
    coverage: coverage
      ? { discovered: coverage.discovered, analyzed: coverage.analyzed, skipped: coverage.skipped, failed: coverage.failed, complete: coverage.complete, listingTruncated: coverage.listingTruncated }
      : null,
    codeAnalysis: codeAnalysis
      ? { modules: codeAnalysis.modules, analysed: codeAnalysis.analysed, findings: codeAnalysis.findings, actionable: codeAnalysis.actionable, byKind: codeAnalysis.byKind, limitations: codeAnalysis.limitations.slice(0, 5) }
      : null,
    flags: { analysed: input.flags.length, withFindings: flags.length, byClassification },
    warnings: [...new Set(input.scan.warnings.map((w) => w.code))].slice(0, 20),
    codeFindings: codeItems,
    flagFindings: flagItems,
    omitted: { codeFindings: code.length - codeItems.length, flagFindings: flags.length - flagItems.length },
  };

  // Paths, symbols and flag keys are what the summary is about: keep them, mask anything credential-like.
  const preserve = [...codeItems.flatMap((c) => [c.filePath, ...(c.symbol ? [c.symbol] : [])]), ...flagItems.map((f) => f.flagKey)];
  const redacted = redactDeep(context, { preserve });

  // Trim whole findings (the lowest-ranked of the longer list first) until the request fits.
  const budget = input.maxInputTokens - estimateTokens(SCAN_SUMMARY_SYSTEM_PROMPT) - 200;
  while (estimateTokens(JSON.stringify(redacted)) > budget && (redacted.codeFindings.length || redacted.flagFindings.length)) {
    const fromCode = redacted.codeFindings.length >= redacted.flagFindings.length;
    const dropped = fromCode ? redacted.codeFindings.pop() : redacted.flagFindings.pop();
    if (dropped) refs.delete(dropped.ref);
    if (fromCode) redacted.omitted.codeFindings++;
    else redacted.omitted.flagFindings++;
  }
  return { context: redacted, refs, totals: { codeFindings: code.length, flagFindings: flags.length } };
}

/** Stores the outcome with every cited ref resolved to a real finding id (unknown refs are dropped). */
export function toStoredScanSummary(
  outcome: AiScanOutcome,
  built: { context: AiScanContext; refs: Map<string, SummaryRef>; totals: { codeFindings: number; flagFindings: number } },
  now: Date,
): ScanAiSummary {
  const base = {
    basis: {
      codeFindings: built.totals.codeFindings,
      flagFindings: built.totals.flagFindings,
      sentCodeFindings: built.context.codeFindings.length,
      sentFlagFindings: built.context.flagFindings.length,
    },
    provider: outcome.metadata.provider.slice(0, 60),
    model: outcome.metadata.model.slice(0, 100),
    promptVersion: outcome.metadata.promptVersion.slice(0, 40),
    inputTokens: outcome.metadata.inputTokens,
    outputTokens: outcome.metadata.outputTokens,
    generatedAt: now,
  };
  if (outcome.status === "failed") {
    return { ...emptySummary("failed", `AI summary unavailable: ${outcome.error.message}`.slice(0, 400), now), ...base };
  }
  const r = outcome.response;
  let dropped = 0;
  const keyPoints = r.keyPoints.flatMap((p) => {
    const cited = [...new Set(p.refs.map((ref) => ref.trim().toLowerCase()))];
    const known = cited.flatMap((ref) => {
      const hit = built.refs.get(ref);
      if (!hit) dropped++;
      return hit ? [hit] : [];
    });
    // A point that only cites findings the analysis didn't produce is not grounded: drop it.
    if (cited.length > 0 && known.length === 0) return [];
    return [{ text: p.text, refs: known }];
  });
  return {
    status: "succeeded",
    reason: null,
    overview: r.overview,
    keyPoints,
    riskSummary: r.riskSummary,
    cleanupSummary: r.cleanupSummary,
    uncertainty: r.uncertainty,
    nextSteps: r.nextSteps,
    droppedReferences: dropped,
    ...base,
  };
}

/** A summary record that says why there is no AI text (never a guess at the content). */
export function emptySummary(status: ScanAiSummary["status"], reason: string, now: Date): ScanAiSummary {
  return {
    status,
    reason: reason.slice(0, 400),
    overview: null,
    keyPoints: [],
    riskSummary: null,
    cleanupSummary: null,
    uncertainty: null,
    nextSteps: [],
    basis: null,
    droppedReferences: 0,
    provider: null,
    model: null,
    promptVersion: null,
    inputTokens: null,
    outputTokens: null,
    generatedAt: now,
  };
}
