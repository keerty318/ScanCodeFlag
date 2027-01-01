import type { AiDiagnosis } from "@/domain/ai/setup";
import type { AiFlagContext, AiOutcome, AiScanContext, AiScanOutcome } from "@/domain/ai/types";
import type { FileStore } from "@/domain/data/file-store";
import type { CodeExplainer } from "@/domain/services/code-cleanup-service";
import type { AnalysisConfig } from "@/domain/analysis/config";
import type { DetectionEngine } from "@/domain/detection/engine";
import type { RepositorySource } from "@/domain/detection/sources";
import type { Snapshot } from "@/domain/data/store";
import type { Repository } from "@/domain/models";

/**
 * Dependencies of the scan pipeline, injected so the worker is pure domain
 * code: production wires GitHub, Firestore and settings; tests wire in-memory
 * sources and fakes.
 */

/** Opens the code of a repository branch. Throws StageError when impossible. */
export interface ScanSourceFactory {
  open(organizationId: string, repository: Snapshot<Repository>, branch: string): Promise<RepositorySource>;
}

export interface UsageSnapshot {
  windowDays: number;
  /** Aggregates per flag key across recent completed imports (exact key; this repository or no repository). */
  byFlag: Map<string, { environment: string; evaluations: number; enabledEvaluations: number; lastSeenAt: Date; repositoryScoped?: boolean }[]>;
  /** Imported keys that match a scanned key only when letter case is ignored ("imported ≠ scanned"); never matched. */
  caseMismatches?: string[];
  /** Aggregates skipped because they belong to another repository. */
  otherRepositoryRows?: number;
}

export interface UsageLoader {
  /** Usage from completed real imports (legacy demo-mode imports are never used), matched reliably to this repository. */
  load(organizationId: string, flagKeys: readonly string[], repositoryId?: string): Promise<UsageSnapshot>;
}

export interface AiEnricher {
  /** "disabled": org turned AI off; "unavailable": on but no working provider (e.g. missing API key). */
  status(organizationId: string): Promise<"enabled" | "disabled" | "unavailable">;
  /** Why: the organization setting and the provider setup (variable names only). */
  diagnose?(organizationId: string): Promise<AiDiagnosis>;
  /**
   * Per-organization limits: whether code is withheld (setting or missing consent), the per-scan
   * flag budget, and the server's per-scan token budget (null = unlimited).
   */
  options(organizationId: string): Promise<{ redactCode: boolean; maxFlagsPerScan: number; maxTokensPerScan?: number | null; maxInputTokens?: number | null }>;
  /** Analyses each flag; never throws per flag (failures are returned as outcomes). */
  analyze(organizationId: string, items: { flagKey: string; context: AiFlagContext }[], meta: { correlationId: string }): Promise<Map<string, AiOutcome>>;
  /** Repository-level summary of the scan's persisted findings (one call; never throws). */
  summarizeScan?(organizationId: string, context: AiScanContext, meta: { correlationId: string }): Promise<AiScanOutcome>;
}

export interface ScanPipelineConfig {
  /** Files per detecting_flags step (keeps each step short and resumable). */
  batchSize: number;
  /** How long a worker may hold a scan before another may take over. */
  leaseMs: number;
  /** Base delay for automatic retries (doubles per attempt). */
  retryBaseMs: number;
  /** A non-terminal scan untouched for this long is considered stuck. */
  staleAfterMs: number;
  /** Flags analysed per ai_enrichment step (all in parallel; keeps a step inside the lease). */
  aiBatchSize: number;
}

export const DEFAULT_PIPELINE_CONFIG: ScanPipelineConfig = {
  batchSize: 200,
  leaseMs: 2 * 60 * 1000,
  retryBaseMs: 5_000,
  staleAfterMs: 5 * 60 * 1000,
  aiBatchSize: 4,
};

export interface ScanPipelinePorts {
  sources: ScanSourceFactory;
  engineFor: (organizationId: string) => Promise<DetectionEngine>;
  usage: UsageLoader;
  analysisConfigFor: (organizationId: string) => Promise<AnalysisConfig>;
  ai: AiEnricher;
  /** Advisory explanations of unused-code findings (same AI settings and provider). */
  codeAi?: CodeExplainer | null;
  /** Where the scan report CSV is stored; without it no report file is written. */
  reports?: FileStore | null;
}

/** Stage failure with explicit retry/criticality semantics. */
export class StageError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly options: { retryable: boolean } = { retryable: false },
  ) {
    super(message);
    this.name = "StageError";
  }
}
