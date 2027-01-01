import type { Detection } from "@/domain/detection/types";
import type { CodeReference, ConfigDeclaration, FlagSignals } from "@/domain/analysis/types";
import type { FeatureFlag } from "@/domain/models/feature-flag";

/**
 * Builds FlagSignals from what the platform stores: the flag document,
 * detections from the latest scan, usage aggregates and repository activity.
 */

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Literal boolean fallback passed to the SDK call on this line, e.g.
 * `boolVariation("k", ctx, false)` → false, `getValueAsync("k", true)` → true.
 * Returns null when there is no literal boolean argument after the key.
 */
export function extractFallback(snippet: string, flagKey: string): boolean | null {
  const match = snippet.match(
    new RegExp(`["'\`]${escapeRegex(flagKey)}["'\`]\\s*,\\s*(?:[^,()]*,\\s*){0,3}?(true|false|True|False)\\s*[,)]`),
  );
  return match ? match[1]!.toLowerCase() === "true" : null;
}

export interface ScanReferenceInput {
  detection: Pick<Detection, "flagKey" | "sourceFile" | "lineNumber" | "codeSnippet" | "conditionalBehavior"> & { inTest?: boolean };
  repositoryId: string | null;
  branch: string | null;
}

export interface UsageAggregateInput {
  environment: string;
  evaluations: number;
  enabledEvaluations: number;
  lastSeenAt: Date;
}

export interface BuildSignalsInput {
  flag: Pick<FeatureFlag, "key" | "classification" | "owner" | "firstSeenAt" | "lastSeenAt">;
  scan: {
    scannedAt: Date;
    references: ScanReferenceInput[];
    trackedBranches: string[];
    defaultBranches: string[];
    declarations?: ConfigDeclaration[];
    dynamicReferenceFiles?: number;
  } | null;
  usage: { windowDays: number; aggregates: UsageAggregateInput[] } | null;
  repository?: FlagSignals["repository"];
  openReferences?: FlagSignals["openReferences"];
}

export function buildFlagSignals(input: BuildSignalsInput): FlagSignals {
  const references: CodeReference[] = (input.scan?.references ?? []).map((r) => ({
    sourceFile: r.detection.sourceFile,
    lineNumber: r.detection.lineNumber,
    repositoryId: r.repositoryId,
    branch: r.branch,
    negated: r.detection.conditionalBehavior.negated,
    conditional: r.detection.conditionalBehavior.kind !== "none" && r.detection.conditionalBehavior.kind !== "assignment",
    fallbackValue: extractFallback(r.detection.codeSnippet, r.detection.flagKey),
    inTest: r.detection.inTest ?? false,
  }));

  let usage: FlagSignals["usage"] = null;
  if (input.usage) {
    const byEnv = new Map<string, { evaluations: number; enabledEvaluations: number; lastEvaluatedAt: Date | null }>();
    for (const a of input.usage.aggregates) {
      const env = byEnv.get(a.environment) ?? { evaluations: 0, enabledEvaluations: 0, lastEvaluatedAt: null };
      env.evaluations += a.evaluations;
      env.enabledEvaluations += a.enabledEvaluations;
      if (a.evaluations > 0 && (!env.lastEvaluatedAt || a.lastSeenAt > env.lastEvaluatedAt)) env.lastEvaluatedAt = a.lastSeenAt;
      byEnv.set(a.environment, env);
    }
    const environments = [...byEnv.entries()].map(([name, e]) => ({ name, ...e })).sort((a, b) => a.name.localeCompare(b.name));
    const last = environments.map((e) => e.lastEvaluatedAt).filter((d): d is Date => d !== null).sort((a, b) => b.getTime() - a.getTime())[0];
    usage = { windowDays: input.usage.windowDays, lastEvaluatedAt: last ?? null, environments };
  }

  return {
    flagKey: input.flag.key,
    flagType: input.flag.classification,
    ownerKnown: Boolean(input.flag.owner && (input.flag.owner.uid || input.flag.owner.email || input.flag.owner.team)),
    createdAt: input.flag.firstSeenAt,
    code: input.scan
      ? {
          lastScannedAt: input.scan.scannedAt,
          lastReferencedAt: references.length ? input.scan.scannedAt : input.flag.lastSeenAt,
          references,
          trackedBranches: input.scan.trackedBranches,
          defaultBranches: input.scan.defaultBranches,
          declarations: input.scan.declarations ?? [],
          dynamicReferenceFiles: input.scan.dynamicReferenceFiles ?? 0,
        }
      : null,
    usage,
    repository: input.repository ?? null,
    openReferences: input.openReferences ?? null,
  };
}
