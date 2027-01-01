import { applyAiEnrichment, sanitizeSummary } from "@/domain/analysis/ai-enrichment";
import type { HealthResult } from "@/domain/analysis/types";
import type { AiOutcome } from "@/domain/ai/types";
import type { AiAnalysis } from "@/domain/models/finding";
import type { HealthSnapshot } from "@/domain/scans/artifacts";

const REMOVAL_ACTIONS = new Set(["remove_flag_and_dead_code", "remove_from_provider", "review_and_remove"]);

export interface StoredAiResult {
  aiAnalysis: AiAnalysis;
  /** Plain-text reasoning shown as the AI explanation (null on failure). */
  aiSummary: string | null;
  aiAdvisories: string[];
}

/**
 * Turns a provider outcome into what is stored on the scan state and finding.
 * The deterministic snapshot is only read: disagreements become advisory
 * notes, and nothing here can change classification, score, risk, confidence,
 * recommended action or the safety decisions.
 */
export function toStoredAiResult(outcome: AiOutcome, result: HealthSnapshot): StoredAiResult {
  const meta = {
    provider: outcome.metadata.provider.slice(0, 60),
    model: outcome.metadata.model.slice(0, 100),
    promptVersion: outcome.metadata.promptVersion,
    attempts: Math.min(outcome.metadata.attempts, 10),
    latencyMs: Math.max(0, Math.round(outcome.metadata.latencyMs)),
    inputTokens: outcome.metadata.inputTokens,
    outputTokens: outcome.metadata.outputTokens,
    analyzedAt: outcome.metadata.analyzedAt,
  };

  if (outcome.status === "failed") {
    return {
      aiAnalysis: {
        status: "failed",
        classification: null,
        confidence: null,
        riskLevel: null,
        reasoning: null,
        recommendedAction: null,
        requiresManualReview: null,
        potentialRisks: [],
        agreesWithDeterministic: null,
        advisories: [],
        error: { kind: outcome.error.kind, message: outcome.error.message.slice(0, 300) },
        ...meta,
      },
      aiSummary: null,
      aiAdvisories: [],
    };
  }

  const r = outcome.response;
  const enriched = applyAiEnrichment(result as unknown as HealthResult, {
    summary: r.reasoning,
    suggestedClassification: r.classification,
    suggestedAction: r.recommendedAction,
    suggestedRiskLevel: r.riskLevel,
    recommendsManualReview: r.requiresManualReview,
    claimsSafeToRemove: !r.requiresManualReview && REMOVAL_ACTIONS.has(r.recommendedAction),
  });
  const advisories = enriched.aiAdvisories.slice(0, 10);
  return {
    aiAnalysis: {
      status: "succeeded",
      classification: r.classification,
      confidence: r.confidence,
      riskLevel: r.riskLevel,
      reasoning: enriched.aiSummary,
      recommendedAction: r.recommendedAction,
      requiresManualReview: r.requiresManualReview,
      potentialRisks: r.potentialRisks.map((p) => sanitizeSummary(p)?.slice(0, 300)).filter((p): p is string => !!p).slice(0, 10),
      agreesWithDeterministic: r.classification === result.classification,
      advisories,
      error: null,
      ...meta,
    },
    aiSummary: enriched.aiSummary,
    aiAdvisories: advisories,
  };
}
