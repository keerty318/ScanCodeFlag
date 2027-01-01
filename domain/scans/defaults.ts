import { usageAggregatesCollection } from "@/domain/data/collections";
import type { FileStore } from "@/domain/data/file-store";
import { codeContextFor } from "@/domain/ai/code-explanations";
import type { CodeExplainer } from "@/domain/services/code-cleanup-service";
import { isLegacyDemoImport } from "@/domain/legacy/demo-records";
import type { Repositories } from "@/domain/data/repositories";
import { SettingsRepository } from "@/domain/data/repositories/settings";
import { sendsCodeToAi } from "@/domain/models/settings";
import type { DataStore } from "@/domain/data/store";
import { resolveAnalysisConfig } from "@/domain/analysis/config";
import { daysSince } from "@/domain/analysis/components";
import { engineFromSettings } from "@/domain/detection/from-settings";
import type { AiAnalysisService } from "@/domain/ai/service";
import type { AiOutcome } from "@/domain/ai/types";
import { AI_ENV, type AiDiagnosis } from "@/domain/ai/setup";
import type { AiEnricher, ScanPipelinePorts, ScanSourceFactory, UsageLoader, UsageSnapshot } from "@/domain/scans/ports";

/** How many recent completed imports feed a scan's usage signals. */
export const USAGE_IMPORTS_PER_SCAN = 50;

/**
 * Loads usage aggregates from the organization's most recent completed
 * imports. Rows are matched to the scan only where the match is reliable:
 * the exact flag key, and either this repository or no repository at all (flag
 * keys are organization-wide in flag services). Rows for another repository
 * never count, and keys that differ only in letter case are reported, not
 * matched. windowDays spans from the earliest matched aggregate to now (0 = no
 * usage data, which analysis treats as "missing", never as "unused").
 */
export function firestoreUsageLoader(store: DataStore, repos: Repositories, now: () => Date): UsageLoader {
  return {
    async load(organizationId, flagKeys, repositoryId): Promise<UsageSnapshot> {
      const wanted = new Set(flagKeys);
      const byLowerCase = new Map(flagKeys.map((k) => [k.toLowerCase(), k]));
      const page = await repos.usageImports.listFiltered(organizationId, { status: "completed" }, { limit: USAGE_IMPORTS_PER_SCAN });
      const imports = { items: page.items.filter((i) => !isLegacyDemoImport(i.data.format)) };
      const byFlag: UsageSnapshot["byFlag"] = new Map();
      const caseMismatches = new Set<string>();
      let otherRepositoryRows = 0;
      let earliest: Date | null = null;
      for (const imp of imports.items) {
        for (const { data } of await store.query(usageAggregatesCollection(organizationId, imp.id))) {
          if (repositoryId && data.repositoryId && data.repositoryId !== repositoryId) {
            otherRepositoryRows++;
            continue;
          }
          if (!earliest || data.firstSeenAt < earliest) earliest = data.firstSeenAt;
          if (!wanted.has(data.flagKey)) {
            const near = byLowerCase.get(data.flagKey.toLowerCase());
            if (near) caseMismatches.add(`${data.flagKey} ≠ ${near}`);
            continue;
          }
          const list = byFlag.get(data.flagKey) ?? [];
          list.push({ environment: data.environment, evaluations: data.evaluations, enabledEvaluations: data.enabledEvaluations, lastSeenAt: data.lastSeenAt, repositoryScoped: data.repositoryId !== null });
          byFlag.set(data.flagKey, list);
        }
      }
      const windowDays = earliest ? Math.min(365, Math.max(1, daysSince(now(), earliest))) : 0;
      return { windowDays, byFlag, caseMismatches: [...caseMismatches].sort().slice(0, 20), otherRepositoryRows };
    },
  };
}

/**
 * AI enrichment until an AI provider is configured (later phase): "disabled"
 * when the organization turned AI off, "unavailable" when it's on but no
 * provider exists. Either way deterministic findings are kept.
 */
/** Runs `fn` over items with at most `limit` in flight; keeps input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Advisory explanations for unused-code findings, gated by the same AI settings. */
/** The organization's AI setting plus the provider setup (variable names only). */
function diagnoser(settings: SettingsRepository, service: AiAnalysisService | null) {
  return async (organizationId: string): Promise<AiDiagnosis> => ({
    orgEnabled: (await settings.get(organizationId, "ai")).enabled,
    provider: service ? service.setup : { configured: false, missing: [AI_ENV.apiKey], optional: [] },
  });
}

export function settingsCodeExplainer(store: DataStore, service: AiAnalysisService | null = null): CodeExplainer {
  const settings = new SettingsRepository(store);
  return {
    diagnose: diagnoser(settings, service),
    async status(organizationId) {
      const ai = await settings.get(organizationId, "ai");
      if (!ai.enabled) return "disabled";
      return service?.provider.isConfigured() ? "enabled" : "unavailable";
    },
    async maxPerScan(organizationId) {
      return (await settings.get(organizationId, "ai")).maxCodeFindingsPerScan;
    },
    async explain(organizationId, finding) {
      const ai = await settings.get(organizationId, "ai");
      // Code is withheld unless the organization allows it and an admin recorded consent.
      return service!.explainCodeFinding(codeContextFor(finding, { redactCode: !sendsCodeToAi(ai) }));
    },
  };
}

/**
 * AI port backed by the organization's AI settings and a provider-agnostic
 * AiAnalysisService (null when no provider is wired). AI runs only when the
 * organization enabled it AND a provider with an API key is configured.
 */
export function settingsAiEnricher(store: DataStore, service: AiAnalysisService | null = null, concurrency = 4): AiEnricher {
  const settings = new SettingsRepository(store);
  return {
    diagnose: diagnoser(settings, service),
    async status(organizationId) {
      const ai = await settings.get(organizationId, "ai");
      if (!ai.enabled) return "disabled";
      return service?.provider.isConfigured() ? "enabled" : "unavailable";
    },
    async options(organizationId) {
      const ai = await settings.get(organizationId, "ai");
      return { redactCode: !sendsCodeToAi(ai), maxFlagsPerScan: ai.maxFlagsPerScan, maxTokensPerScan: service?.limits.maxTokensPerScan ?? null, maxInputTokens: service?.limits.maxInputTokens ?? null };
    },
    async summarizeScan(_organizationId, context, meta) {
      return service!.summarizeScan(context, meta);
    },
    async analyze(_organizationId, items, meta) {
      const outcomes = new Map<string, AiOutcome>();
      if (!service) return outcomes;
      const results = await mapWithConcurrency(items, concurrency, (item) => service.analyze(item.context, meta));
      items.forEach((item, i) => outcomes.set(item.flagKey, results[i]!));
      return outcomes;
    },
  };
}

export function defaultPipelinePorts(
  store: DataStore,
  repos: Repositories,
  sources: ScanSourceFactory,
  now: () => Date,
  ai: AiAnalysisService | null = null,
  /** Optional cache for the scan report CSV (REPORT_STORAGE=firebase; in-memory in tests). Null: generated on download. */
  reports: FileStore | null = null,
): ScanPipelinePorts {
  const settings = new SettingsRepository(store);
  return {
    sources,
    codeAi: settingsCodeExplainer(store, ai),
    reports,
    engineFor: async (organizationId) => engineFromSettings(await settings.get(organizationId, "scanning")),
    usage: firestoreUsageLoader(store, repos, now),
    analysisConfigFor: async (organizationId) =>
      resolveAnalysisConfig(await settings.get(organizationId, "analysis"), await settings.get(organizationId, "general")),
    ai: settingsAiEnricher(store, ai),
  };
}
