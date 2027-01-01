import type { AiCodeContext, AiCodeOutcome } from "@/domain/ai/types";
import { CODE_FINDING_KIND_LABELS, type CodeAiSummary, type CodeFinding } from "@/domain/models/code-finding";
import { redactDeep } from "@/domain/security/redact";

/**
 * Shared by the scan pipeline (every finding) and CodeCleanupService (on
 * request): what the AI sees, and how its answer is stored. The answer is
 * advisory: it can't change the finding, its confidence or what may be
 * deleted, and it can't recommend a deletion the analysis doesn't allow.
 */

export const WITHHELD_SNIPPET = "[code withheld by organization settings]";

/**
 * `redactCode` withholds the snippet entirely (the organization's setting, or
 * no recorded consent). Every string sent is also passed through the secret
 * redactor; the finding's own paths and symbol are kept so evidence stays readable.
 */
export function codeContextFor(f: CodeFinding, options: { redactCode: boolean }): AiCodeContext {
  const preserve = [f.filePath, ...f.related.map((r) => r.path), ...(f.symbol ? [f.symbol] : [])];
  return redactDeep<AiCodeContext>({
    kind: CODE_FINDING_KIND_LABELS[f.kind],
    symbol: f.symbol,
    symbolKind: f.symbolKind,
    filePath: f.filePath,
    lines: f.endLine > f.startLine ? `${f.startLine}-${f.endLine}` : String(f.startLine),
    evidence: f.evidence,
    confidence: f.confidence,
    reviewOnly: !f.actionable,
    reviewOnlyReason: f.reviewOnlyReason,
    deletionRisk: f.deletionRisk,
    reasons: f.reasons.map((r) => r.message),
    checked: f.checked,
    related: f.related.map((r) => `${r.path}${r.line ? `:${r.line}` : ""} (${r.note})`),
    risks: f.risks,
    snippet: options.redactCode ? WITHHELD_SNIPPET : f.snippet.slice(0, 1500),
  }, { preserve });
}

export function toCodeAiSummary(outcome: AiCodeOutcome, finding: Pick<CodeFinding, "actionable">, now: Date): CodeAiSummary {
  const meta = {
    provider: outcome.metadata.provider.slice(0, 60),
    model: outcome.metadata.model.slice(0, 100),
    inputTokens: outcome.metadata.inputTokens,
    outputTokens: outcome.metadata.outputTokens,
    generatedAt: now,
  };
  if (outcome.status === "failed") {
    return {
      status: "failed",
      summary: null,
      whatItDoes: null,
      whySuspected: null,
      checked: [],
      risks: [],
      additionalChecks: [],
      recommendation: null,
      error: outcome.error.message.slice(0, 300),
      ...meta,
    };
  }
  const r = outcome.response;
  return {
    status: "succeeded",
    summary: r.summary,
    whatItDoes: r.whatItDoes,
    whySuspected: r.whySuspected,
    checked: r.checked.slice(0, 8),
    risks: r.risks.slice(0, 6),
    additionalChecks: r.additionalChecks.slice(0, 6),
    // The AI never authorizes a deletion the deterministic analysis doesn't allow.
    recommendation: !finding.actionable && r.recommendation === "propose_deletion" ? "investigate" : r.recommendation,
    error: null,
    ...meta,
  };
}

/** One line for reports and lists. */
export function aiSummaryText(s: CodeAiSummary | null, aiStatus?: "disabled" | "unavailable" | null): string {
  if (s?.status === "succeeded") {
    const rec = s.recommendation ? ` Recommendation: ${s.recommendation.replace("_", " ")}.` : "";
    return `${s.summary ?? ""}${rec}`.trim();
  }
  if (s?.status === "failed") return `AI summary unavailable (failed: ${s.error ?? "unknown error"}).`;
  if (aiStatus === "disabled") return "AI summary unavailable (AI is turned off for this organization).";
  if (aiStatus === "unavailable") return "AI summary unavailable (no AI provider is configured).";
  return "AI summary unavailable.";
}
