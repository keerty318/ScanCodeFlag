import { HEALTH_CLASSIFICATIONS, type HealthResult } from "@/domain/analysis/types";

/**
 * AI enrichment boundary. AI output can add a human-friendly summary and
 * *advisory* notes, nothing else. Classification, score, confidence, risk,
 * reason codes, recommended action and the safety decisions
 * (automaticCleanupSafe / requiresManualReview) are copied from the frozen
 * deterministic result and cannot be changed here.
 */

export interface AiSuggestion {
  summary: string;
  suggestedClassification?: string;
  suggestedAction?: string;
  /** e.g. the model believes the flag is safe to delete. Recorded, never applied. */
  claimsSafeToRemove?: boolean;
  suggestedRiskLevel?: string;
  /** The model asks for a human review the deterministic result doesn't require. */
  recommendsManualReview?: boolean;
  /** Anything else the model returned; ignored. */
  [key: string]: unknown;
}

export interface EnrichedHealthResult extends HealthResult {
  aiSummary: string | null;
  /** Where the AI disagreed with the deterministic result (shown as advisory only). */
  aiAdvisories: string[];
}

const MAX_SUMMARY = 2000;

function sanitizeSummary(text: unknown): string | null {
  if (typeof text !== "string") return null;
  // Plain text only: strip control characters and markup brackets; cap length.
  const cleaned = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/[<>]/g, "").trim();
  return cleaned ? cleaned.slice(0, MAX_SUMMARY) : null;
}

export { sanitizeSummary };

export function applyAiEnrichment(result: HealthResult, ai: AiSuggestion | null): EnrichedHealthResult {
  const advisories: string[] = [];
  if (ai) {
    if (
      typeof ai.suggestedClassification === "string" &&
      ai.suggestedClassification !== result.classification &&
      (HEALTH_CLASSIFICATIONS as readonly string[]).includes(ai.suggestedClassification)
    ) {
      advisories.push(`AI suggested "${ai.suggestedClassification}"; the deterministic classification "${result.classification}" stands.`);
    }
    if (typeof ai.suggestedAction === "string" && ai.suggestedAction !== result.recommendedAction) {
      advisories.push(`AI suggested action "${ai.suggestedAction.slice(0, 60)}"; the deterministic recommendation stands.`);
    }
    if (typeof ai.suggestedRiskLevel === "string" && ai.suggestedRiskLevel !== result.riskLevel) {
      advisories.push(`AI rated the risk "${ai.suggestedRiskLevel.slice(0, 20)}"; the deterministic risk "${result.riskLevel}" stands.`);
    }
    if (ai.recommendsManualReview === true && !result.requiresManualReview) {
      advisories.push("AI recommends a manual review before any cleanup.");
    }
    if (ai.claimsSafeToRemove === true && !result.automaticCleanupSafe) {
      advisories.push(`AI considered the flag safe to remove, but deterministic safety checks failed (${result.safetyBlockers.join(", ")}). Manual review is still required.`);
    }
  }
  // Spread the frozen deterministic result first; only the two AI fields are added.
  return Object.freeze({
    ...result,
    aiSummary: ai ? sanitizeSummary(ai.summary) : null,
    aiAdvisories: advisories,
  });
}
