import { z } from "zod";
import { RISK_LEVELS } from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { RECOMMENDED_ACTIONS } from "@/domain/models/finding";

/**
 * Provider-agnostic AI analysis types. The AI is advisory: it receives a
 * minimal, redacted context and returns a structured opinion that is validated
 * and stored next to (never instead of) the deterministic result.
 */

/** Bump when the prompt or context shape changes; stored with every analysis. */
export const AI_PROMPT_VERSION = "flag-analysis-v1";

// ---------------------------------------------------------------- input

/** Everything the AI is allowed to see about one flag. Nothing else is sent. */
export interface AiFlagContext {
  flagName: string;
  codeSnippets: { file: string; line: number; code: string }[];
  usageSummary: {
    windowDays: number;
    evaluationCount: number;
    enabledRatio: number | null;
    environments: { name: string; evaluations: number; enabledRatio: number | null; daysSinceLastEvaluation: number | null }[];
  } | null;
  repositoryActivity: { archived: boolean; score: number | null; detail: string | null };
  deterministic: {
    classification: (typeof HEALTH_CLASSIFICATIONS)[number];
    score: number;
    confidence: number;
    riskLevel: (typeof RISK_LEVELS)[number];
    recommendedAction: (typeof RECOMMENDED_ACTIONS)[number];
    reasonCodes: string[];
    safetyBlockers: string[];
    signals: { name: string; score: number; weight: number; available: boolean; detail: string }[];
  };
}

// ---------------------------------------------------------------- output

/** Common synonyms models use for our action vocabulary. */
const ACTION_ALIASES: Record<string, (typeof RECOMMENDED_ACTIONS)[number]> = {
  remove_flag: "remove_flag_and_dead_code",
  remove: "remove_flag_and_dead_code",
  delete_flag: "remove_flag_and_dead_code",
  review: "review_and_remove",
  investigate: "investigate_risk",
  gather_more_data: "collect_more_data",
  more_data: "collect_more_data",
};

const normalizeEnum = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : v);

/** Strict validation of the model's JSON. Unknown keys are dropped. */
export const aiAnalysisResponseSchema = z.object({
  classification: z.preprocess(normalizeEnum, z.enum(HEALTH_CLASSIFICATIONS)),
  confidence: z.number().finite().min(0, "confidence must be between 0 and 1").max(1, "confidence must be between 0 and 1"),
  riskLevel: z.preprocess(normalizeEnum, z.enum(RISK_LEVELS)),
  reasoning: z.string().trim().min(1).max(2000),
  recommendedAction: z.preprocess((v) => {
    const n = normalizeEnum(v);
    return typeof n === "string" ? (ACTION_ALIASES[n] ?? n) : n;
  }, z.enum(RECOMMENDED_ACTIONS)),
  requiresManualReview: z.boolean(),
  potentialRisks: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
});
export type AiAnalysisResponse = z.output<typeof aiAnalysisResponseSchema>;

// ---------------------------------------------------------------- provider port

export interface AiCompletionRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface AiCompletionResult {
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** A chat-completion backend. Implementations live server-side (lib/ai). */
export interface AIProvider {
  /** Stable provider id stored with each analysis, e.g. "openai-compatible". */
  readonly id: string;
  readonly model: string;
  /** False when required configuration (e.g. the API key) is missing. */
  isConfigured(): boolean;
  complete(request: AiCompletionRequest, signal: AbortSignal): Promise<AiCompletionResult>;
}

export const AI_ERROR_KINDS = [
  "missing_api_key",
  "timeout",
  "rate_limited",
  "provider_error",
  "invalid_response",
  "safety_refusal",
  "token_limit",
] as const;
export type AiErrorKind = (typeof AI_ERROR_KINDS)[number];

/** Provider/parse failure with retry semantics. Messages never contain secrets. */
export class AiError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly status: number | null;
  constructor(
    readonly kind: AiErrorKind,
    message: string,
    options: { retryable?: boolean; retryAfterMs?: number | null; status?: number } = {},
  ) {
    super(message);
    this.name = "AiError";
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.status = options.status ?? null;
  }
}

// ---------------------------------------------------------------- stored result

export interface AiCallMetadata {
  provider: string;
  model: string;
  promptVersion: string;
  attempts: number;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  analyzedAt: Date;
}

export type AiOutcome =
  | { status: "succeeded"; response: AiAnalysisResponse; metadata: AiCallMetadata }
  | { status: "failed"; error: { kind: AiErrorKind; message: string }; metadata: AiCallMetadata };

// ---------------------------------------------------------------- unused-code explanations

/** Minimal context for explaining one unused-code finding (code is redacted and truncated). */
export interface AiCodeContext {
  kind: string;
  symbol: string | null;
  symbolKind: string | null;
  filePath: string;
  lines: string;
  evidence: string;
  confidence: number;
  /** The deterministic analysis does not allow a deletion: the AI must not recommend one. */
  reviewOnly: boolean;
  reviewOnlyReason: string | null;
  deletionRisk: string;
  reasons: string[];
  /** What the analysis checked (references, imports, configuration, conventions). */
  checked: string[];
  related: string[];
  risks: string[];
  /** Redacted snippet, at most 1,500 characters (or a placeholder when the organization withholds code). */
  snippet: string;
}

const aiText = (max: number) => z.string().trim().min(1).max(max);

export const aiCodeExplanationSchema = z.object({
  summary: aiText(600),
  whatItDoes: aiText(500),
  whySuspected: aiText(600),
  checked: z.array(aiText(200)).max(8).default([]),
  risks: z.array(aiText(200)).max(6).default([]),
  additionalChecks: z.array(aiText(200)).max(6).default([]),
  recommendation: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : v), z.enum(["keep", "investigate", "propose_deletion"])),
});
export type AiCodeExplanation = z.output<typeof aiCodeExplanationSchema>;

export type AiCodeOutcome =
  | { status: "succeeded"; response: AiCodeExplanation; metadata: AiCallMetadata }
  | { status: "failed"; error: { kind: AiErrorKind; message: string }; metadata: AiCallMetadata };

// ---------------------------------------------------------------- repository-level scan summary

export const AI_SCAN_SUMMARY_PROMPT_VERSION = "scan-summary-v1";

/**
 * Persisted results of one scan, as sent for the repository-level summary.
 * Findings carry short references ("c1", "f1") that the model must cite; they
 * are mapped back to real finding ids on our side. No source code is sent.
 */
export interface AiScanContext {
  coverage: { discovered: number; analyzed: number; skipped: number; failed: number; complete: boolean; listingTruncated: boolean } | null;
  codeAnalysis: { modules: number; analysed: number; findings: number; actionable: number; byKind: Record<string, number>; limitations: string[] } | null;
  flags: { analysed: number; withFindings: number; byClassification: Record<string, number> };
  /** Scan warning codes (e.g. PARTIAL_COVERAGE, AI_CODE_FAILED). */
  warnings: string[];
  codeFindings: {
    ref: string;
    kind: string;
    filePath: string;
    symbol: string | null;
    lines: string;
    confidence: number;
    reviewOnly: boolean;
    reviewOnlyReason: string | null;
    deletionRisk: string;
    evidence: string;
    reasons: string[];
  }[];
  flagFindings: {
    ref: string;
    flagKey: string;
    classification: string;
    score: number;
    confidence: number;
    riskLevel: string;
    recommendedAction: string;
    automaticCleanupSafe: boolean;
    reasonCodes: string[];
    safetyBlockers: string[];
  }[];
  /** Findings left out to stay within the request size limit. */
  omitted: { codeFindings: number; flagFindings: number };
}

const refList = z.array(z.string().trim().min(1).max(20)).max(10).default([]);

export const aiScanSummarySchema = z.object({
  overview: aiText(1200),
  keyPoints: z.array(z.object({ text: aiText(400), refs: refList })).max(8).default([]),
  riskSummary: aiText(1000),
  cleanupSummary: aiText(1000),
  uncertainty: aiText(800),
  nextSteps: z.array(aiText(300)).max(6).default([]),
});
export type AiScanSummary = z.output<typeof aiScanSummarySchema>;

export type AiScanOutcome =
  | { status: "succeeded"; response: AiScanSummary; metadata: AiCallMetadata }
  | { status: "failed"; error: { kind: AiErrorKind; message: string }; metadata: AiCallMetadata };
