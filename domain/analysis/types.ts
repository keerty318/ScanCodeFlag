import type { RiskLevel } from "@/domain/models/common";
import type { FlagClassification } from "@/domain/models/feature-flag";
import { HEALTH_CLASSIFICATIONS, RECOMMENDED_ACTIONS } from "@/domain/models/finding";

// Single source of truth: the stored finding model defines the vocabularies.
export { HEALTH_CLASSIFICATIONS, RECOMMENDED_ACTIONS };

/**
 * Deterministic feature-flag health analysis. Inputs are observed signals;
 * outputs are explainable results. AI may only add a summary afterwards
 * (see ai-enrichment.ts) and can never change these fields.
 */

export type HealthClassification = (typeof HEALTH_CLASSIFICATIONS)[number];

export const HEALTH_LABELS: Record<HealthClassification, string> = {
  active: "Active",
  possibly_stale: "Possibly Stale",
  abandoned: "Abandoned",
  unused: "Unused",
  high_risk: "High Risk",
  unknown: "Unknown",
};

export type RecommendedAction = (typeof RECOMMENDED_ACTIONS)[number];

export interface EnvironmentUsage {
  name: string;
  evaluations: number;
  enabledEvaluations: number;
  lastEvaluatedAt: Date | null;
}

export interface CodeReference {
  sourceFile: string;
  lineNumber: number;
  repositoryId: string | null;
  branch: string | null;
  negated: boolean;
  conditional: boolean;
  /** Literal fallback/default value passed to the SDK call, when statically known. */
  fallbackValue: boolean | null;
  /** In a test file: evidence that tests exercise the flag, not production usage. */
  inTest?: boolean;
}

/** Where configuration declares the flag (from config files; never counted as a reference). */
export interface ConfigDeclaration {
  sourceFile: string;
  lineNumber: number;
  provider: string;
  defaultValue: boolean | null;
}

/** Everything the engine knows about one flag. `null` = signal not available. */
export interface FlagSignals {
  flagKey: string;
  flagType: FlagClassification;
  ownerKnown: boolean;
  /** When the flag was first seen/created. */
  createdAt: Date | null;

  /** Code scan data; null when no scan has run. */
  code: {
    lastScannedAt: Date;
    /** Last time a scan found the flag in code (null = never found). */
    lastReferencedAt: Date | null;
    references: CodeReference[];
    /** Branches analysed for this repository/flag set. */
    trackedBranches: string[];
    defaultBranches: string[];
    /** Configuration declarations of this flag. */
    declarations?: ConfigDeclaration[];
    /**
     * Files in the repository that read flags with keys the scanner couldn't
     * resolve (variables, templates). Any of them might read this flag.
     */
    dynamicReferenceFiles?: number;
  } | null;

  /** Imported usage data; null when no usage has been imported. */
  usage: {
    windowDays: number;
    lastEvaluatedAt: Date | null;
    environments: EnvironmentUsage[];
  } | null;

  /** Repository activity (most active repository referencing the flag). */
  repository: {
    lastCommitAt: Date | null;
    commitsLast90Days: number | null;
    archived: boolean;
  } | null;

  /** Open issues / PRs mentioning the flag, where the provider exposes them. */
  openReferences: { issues: number; pullRequests: number } | null;
}

export type ComponentName =
  | "age"
  | "inactivity"
  | "permanentState"
  | "lowUsage"
  | "codeComplexity"
  | "repositoryActivity";

export interface ComponentScore {
  name: ComponentName;
  /** 0–100. Neutral 50 when the signal is missing. */
  score: number;
  /** Normalised weight (weights sum to 1). */
  weight: number;
  /** score × weight, i.e. points added to the staleness score. */
  contribution: number;
  /** False when the underlying signal was unavailable. */
  available: boolean;
  /** Human-readable reason for this component's value. */
  detail: string;
}

export interface EvidenceItem {
  kind: "code" | "usage" | "repository" | "config" | "process";
  label: string;
  value: string | number | boolean | null;
  /** For code evidence. */
  location?: { sourceFile: string; lineNumber: number };
}

export interface HealthResult {
  flagKey: string;
  classification: HealthClassification;
  /** Staleness score 0–100 (rounded weighted sum of components). */
  score: number;
  /** 0–1: how complete and trustworthy the signals were. */
  confidence: number;
  reasonCodes: string[];
  explanation: string;
  recommendedAction: RecommendedAction;
  riskLevel: RiskLevel;
  evidence: EvidenceItem[];
  /** True only when every deterministic safety gate passes. */
  automaticCleanupSafe: boolean;
  requiresManualReview: boolean;
  /** Gates that blocked automatic cleanup (empty when safe). */
  safetyBlockers: string[];
  breakdown: ComponentScore[];
  /** Production served value, if the flag is permanently on/off there. */
  permanentState: "enabled" | "disabled" | null;
}
