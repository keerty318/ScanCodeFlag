import { z } from "zod";
import { branchSchema, environmentSchema, organizationIdSchema, timestampSchema } from "@/domain/models/common";

/**
 * organizations/{organizationId}/settings/{section}. One document per section
 * so each can evolve and be secured independently. Settings never contain
 * secrets: credentials live in Secret Manager / server env.
 */
export const SETTINGS_SECTIONS = ["general", "scanning", "ai", "analysis", "cleanup"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

const globSchema = z.string().trim().min(1).max(200);

export const generalSettingsSchema = z.object({
  /** A flag unused for this many days is considered stale. */
  staleAfterDays: z.number().int().min(7).max(730),
  environments: z.array(environmentSchema).min(1).max(20),
  /** Require approval by someone other than the requester before opening a PR. */
  requireDistinctApprover: z.boolean(),
});

export const scanningSettingsSchema = z.object({
  includeGlobs: z.array(globSchema).max(50),
  excludeGlobs: z.array(globSchema).max(50),
  /** Flag SDK call patterns to recognise, e.g. `useFlag`, `isEnabled`. */
  sdkFunctionNames: z.array(z.string().trim().regex(/^[A-Za-z_$][\w$.]*$/).max(100)).max(50),
  defaultBranchOnly: z.boolean(),
  protectedBranches: z.array(branchSchema).max(20),
});

export const aiSettingsSchema = z.object({
  /** AI only enriches deterministic findings; it never decides on its own. */
  enabled: z.boolean(),
  model: z.string().trim().max(100).nullable(),
  /** Strip code snippets before sending context to the AI provider. */
  redactCode: z.boolean(),
  /**
   * Who confirmed that private repository code excerpts may be sent to the AI
   * provider, and when. Set only by SettingsService (never from input), cleared
   * when code is withheld again. Without it, code is withheld even if redactCode is off.
   */
  codeSharingConsent: z.object({ grantedBy: z.string().min(1).max(128), grantedAt: timestampSchema }).nullable().default(null),
  /** Cost guard: at most this many flags are sent to the AI per scan (highest score first). */
  maxFlagsPerScan: z.number().int().min(1).max(500).default(50),
  /** Cost guard: at most this many unused-code findings are explained by the AI per scan (highest confidence first). */
  maxCodeFindingsPerScan: z.number().int().min(0).max(500).default(100),
});

export type AiSettings = z.output<typeof aiSettingsSchema>;

/** Code excerpts reach the AI provider only when the organization allows it AND an admin recorded consent. */
export function sendsCodeToAi(ai: Pick<AiSettings, "redactCode" | "codeSharingConsent">): boolean {
  return !ai.redactCode && ai.codeSharingConsent !== null;
}

/**
 * Cleanup patch generation. Confidence and evaluation minimums come from the
 * analysis section (autoCleanupMinConfidence, minEvaluations, permanentStateRatio).
 */
export const cleanupSettingsSchema = z.object({
  /** Usage must cover at least this many days before code is changed automatically. */
  minUsageWindowDays: z.number().int().min(1).max(365),
  /** Files matching these globs are public API and never changed automatically. */
  publicApiPaths: z.array(globSchema).max(50),
  /** Upper bound on files in one patch. */
  maxFilesPerPatch: z.number().int().min(1).max(100),
  /** Merging from ScanCodeFlag: failing or still-running CI checks block the merge. */
  requirePassingChecks: z.boolean().default(true),
  /** CI checks that must have reported success before ScanCodeFlag merges (exact names). */
  requiredCheckNames: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  /** When the repository reports no CI checks at all, allow merging after the person explicitly acknowledges it. */
  allowMergeWithoutChecks: z.boolean().default(true),
});

const weight = z.number().min(0).max(1);

/**
 * Health analysis tuning (domain/analysis). Weights are relative and
 * normalised to sum to 1; thresholds drive the deterministic classification.
 */
export const analysisSettingsSchema = z
  .object({
    weights: z.object({
      age: weight,
      inactivity: weight,
      permanentState: weight,
      lowUsage: weight,
      codeComplexity: weight,
      repositoryActivity: weight,
    }),
    /** Score ≥ this → Possibly Stale. */
    possiblyStaleScore: z.number().int().min(1).max(99),
    /** Score ≥ this (and inactive long enough) → Abandoned. */
    abandonedScore: z.number().int().min(2).max(100),
    /** Days without evaluations (or code changes) before a flag can be Abandoned. */
    abandonedAfterDays: z.number().int().min(14).max(1460),
    /** Age at which the age score saturates at 100. */
    maxAgeDays: z.number().int().min(30).max(3650),
    /** Share of evaluations serving one value to call the flag permanently on/off. */
    permanentStateRatio: z.number().min(0.9).max(1),
    /** Minimum evaluations before usage-based judgements are trusted. */
    minEvaluations: z.number().int().min(1).max(1_000_000),
    /** Evaluations/day treated as "high usage" (low-usage score reaches 0). */
    highUsagePerDay: z.number().min(1).max(10_000_000),
    /** Below this confidence the flag is classified Unknown. */
    minConfidence: z.number().min(0).max(1),
    /** Automatic cleanup is never offered above this many code references. */
    autoCleanupMaxReferences: z.number().int().min(0).max(100),
    /** Automatic cleanup requires at least this confidence. */
    autoCleanupMinConfidence: z.number().min(0.5).max(1),
  })
  .refine((v) => Object.values(v.weights).some((w) => w > 0), { message: "At least one weight must be above 0.", path: ["weights"] })
  .refine((v) => v.possiblyStaleScore < v.abandonedScore, {
    message: "The Possibly Stale threshold must be below the Abandoned threshold.",
    path: ["possiblyStaleScore"],
  });

export const SETTINGS_SCHEMAS = {
  general: generalSettingsSchema,
  scanning: scanningSettingsSchema,
  ai: aiSettingsSchema,
  analysis: analysisSettingsSchema,
  cleanup: cleanupSettingsSchema,
} as const;

export type SettingsValues = {
  [K in SettingsSection]: z.infer<(typeof SETTINGS_SCHEMAS)[K]>;
};

export const DEFAULT_SETTINGS: SettingsValues = {
  general: {
    staleAfterDays: 30,
    environments: ["development", "staging", "production"],
    requireDistinctApprover: false,
  },
  scanning: {
    includeGlobs: [
      // Languages the scanner supports (HTML: inline <script> code only).
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,go,java,html,htm}",
      // Configuration files, read for flag declarations only.
      "**/*.{json,yaml,yml,properties}",
      // Example env files only: real .env files may hold secrets and are never read.
      "**/.env.{example,sample,template,dist,defaults}",
    ],
    excludeGlobs: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/*.min.js"],
    sdkFunctionNames: ["isEnabled", "useFlag", "variation", "getFlag", "isFeatureEnabled"],
    defaultBranchOnly: true,
    protectedBranches: ["main", "master"],
  },
  ai: { enabled: false, model: null, redactCode: true, codeSharingConsent: null, maxFlagsPerScan: 50, maxCodeFindingsPerScan: 100 },
  analysis: {
    // stalenessScore = age·0.25 + inactivity·0.30 + permanentState·0.15 + lowUsage·0.15 + codeComplexity·0.10 + repositoryActivity·0.05
    weights: { age: 0.25, inactivity: 0.3, permanentState: 0.15, lowUsage: 0.15, codeComplexity: 0.1, repositoryActivity: 0.05 },
    possiblyStaleScore: 50,
    abandonedScore: 75,
    abandonedAfterDays: 90,
    maxAgeDays: 365,
    permanentStateRatio: 0.99,
    minEvaluations: 100,
    highUsagePerDay: 1000,
    minConfidence: 0.5,
    autoCleanupMaxReferences: 5,
    autoCleanupMinConfidence: 0.8,
  },
  cleanup: {
    minUsageWindowDays: 30,
    publicApiPaths: [],
    maxFilesPerPatch: 20,
    requirePassingChecks: true,
    requiredCheckNames: [],
    allowMergeWithoutChecks: true,
  },
};

/** Stored document = section values + bookkeeping. */
export function settingsDocumentSchema<S extends SettingsSection>(section: S) {
  return (SETTINGS_SCHEMAS[section] as unknown as z.ZodObject).extend({
    organizationId: organizationIdSchema,
    section: z.literal(section),
    updatedAt: timestampSchema,
    updatedBy: z.string().min(1).nullable(),
  });
}

export type SettingsDocument<S extends SettingsSection> = SettingsValues[S] & {
  organizationId: string;
  section: S;
  updatedAt: Date;
  updatedBy: string | null;
};
