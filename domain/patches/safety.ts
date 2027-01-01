import type { HealthClassification } from "@/domain/analysis/types";
import type { FlagClassification } from "@/domain/models/feature-flag";
import { CLEANUP_ELIGIBLE, type FindingStatus } from "@/domain/models/finding";
import type { PatchIssue } from "@/domain/patches/types";

/**
 * Patch-level gates, checked before any file is read. If any gate fails, no
 * patch is generated: the finding needs a person (or more data).
 */

export interface PatchEligibilityInput {
  classification: HealthClassification;
  status: FindingStatus;
  confidence: number;
  risk: "low" | "medium" | "high" | "critical";
  permanentState: "enabled" | "disabled" | null;
  referenceCount: number;
  storedReferenceCount: number;
  usageSummary: {
    windowDays: number;
    evaluationCount: number;
    environments: { name: string; evaluations: number; enabledEvaluations: number }[];
  } | null;
  flagType: FlagClassification;
}

export interface PatchPolicy {
  minConfidence: number;
  minUsageWindowDays: number;
  minEvaluations: number;
  /** Production must serve one value for at least this share of evaluations, in every environment. */
  permanentStateRatio: number;
}

const PROTECTED_TYPES: readonly FlagClassification[] = ["kill_switch", "permission", "operational"];
const TRIAGE_OK: readonly FindingStatus[] = ["open", "reviewed", "approved"];

export interface PatchEligibility {
  blockers: PatchIssue[];
  /** The value production serves (the code path to keep), when known. */
  value: boolean | null;
}

export function evaluatePatchEligibility(input: PatchEligibilityInput, policy: PatchPolicy): PatchEligibility {
  const blockers: PatchIssue[] = [];
  const block = (code: PatchIssue["code"], message: string) => blockers.push({ code, message });

  if (!CLEANUP_ELIGIBLE.includes(input.classification)) {
    block("NOT_ELIGIBLE_CLASSIFICATION", "Only Possibly Stale, Abandoned or Unused flags can be cleaned up.");
  }
  if (!TRIAGE_OK.includes(input.status)) block("FINDING_NOT_TRIAGED", "The finding is ignored, snoozed, rejected or resolved.");
  if (input.confidence < policy.minConfidence) {
    block("LOW_CONFIDENCE", `Analysis confidence is ${Math.round(input.confidence * 100)}%; automatic cleanup needs at least ${Math.round(policy.minConfidence * 100)}%.`);
  }
  if (input.risk === "high" || input.risk === "critical") block("HIGH_RISK", `Risk is ${input.risk}; clean this flag up by hand.`);
  if (PROTECTED_TYPES.includes(input.flagType)) block("PROTECTED_FLAG_TYPE", "Kill switches, permission and operational flags are never removed automatically.");
  if (input.referenceCount === 0) block("NO_CODE_REFERENCES", "The flag isn't referenced in code; retire it in the flag provider instead.");
  if (input.referenceCount > input.storedReferenceCount) {
    block("REFERENCES_INCOMPLETE", `The flag has ${input.referenceCount} references but only ${input.storedReferenceCount} are recorded; clean it up by hand.`);
  }

  const usage = input.usageSummary;
  if (!usage || usage.windowDays < policy.minUsageWindowDays || usage.evaluationCount < policy.minEvaluations) {
    block(
      "INCOMPLETE_USAGE_DATA",
      usage
        ? `Usage covers ${usage.windowDays} days and ${usage.evaluationCount} evaluations; automatic cleanup needs ${policy.minUsageWindowDays} days and ${policy.minEvaluations} evaluations.`
        : "No usage data was imported, so the value production serves is unknown.",
    );
  }

  let value: boolean | null = null;
  if (input.permanentState === null) {
    block("UNKNOWN_FLAG_VALUE", "Production doesn't serve one value consistently, so it's unclear which code path to keep.");
  } else {
    value = input.permanentState === "enabled";
    const conflicting = (usage?.environments ?? []).filter((e) => {
      if (e.evaluations === 0) return false;
      const on = e.enabledEvaluations / e.evaluations;
      return value ? on < policy.permanentStateRatio : on > 1 - policy.permanentStateRatio;
    });
    if (conflicting.length) {
      block(
        "CONFLICTING_ENVIRONMENTS",
        `${conflicting.map((e) => e.name).join(", ")} ${conflicting.length === 1 ? "serves" : "serve"} a different value than production (${value ? "ON" : "OFF"}).`,
      );
    }
  }
  return { blockers, value: blockers.length ? null : value };
}
