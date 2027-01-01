import type { HealthClassification } from "@/domain/analysis/types";
import type { Recommendation } from "@/domain/models/finding";

/**
 * KEEP / REVIEW / CLEANUP for a deterministic result. This is the same rule
 * findings use (`safe_to_remove` only when every safety gate passed):
 *
 *   KEEP    – Active: the evidence says cleanup isn't justified.
 *   CLEANUP – every deterministic safety check passed, so a cleanup can be
 *             proposed for human review (never applied automatically).
 *   REVIEW  – anything else: incomplete or ambiguous evidence (including
 *             Unknown), or a change with meaningful risk.
 *
 * Staleness (classification), risk level and confidence stay separate fields.
 */
export function recommendationForResult(result: {
  classification: HealthClassification;
  automaticCleanupSafe: boolean;
}): Recommendation {
  if (result.classification === "active") return "KEEP";
  return result.automaticCleanupSafe ? "CLEANUP" : "REVIEW";
}

export const RECOMMENDATION_DESCRIPTIONS: Record<Recommendation, string> = {
  KEEP: "Keep: the evidence indicates cleanup isn't justified.",
  REVIEW:
    "Review: the evidence is incomplete or ambiguous, or the change carries risk. A person decides.",
  CLEANUP:
    "Cleanup: the evidence supports proposing a cleanup. A person still reviews and approves it.",
};
