import type { RawRecord } from "@/domain/usage/parse-file";

/**
 * Pluggable usage sources. Uploads (CSV/JSON) produce
 * RawRecords that go through the same validation and aggregation. A future
 * API adapter (e.g. pulling evaluation counts from LaunchDarkly, Unleash or a
 * custom endpoint) implements `UsageApiAdapter` and is registered in
 * `USAGE_API_ADAPTERS`; credentials stay server-side in Secret Manager and
 * are referenced, never stored on the import.
 */

export interface UsageApiAdapterConfig {
  /** Secret Manager reference for the provider credential. */
  credentialRef: string;
  /** Provider-specific settings (project key, base URL, …), validated by the adapter. */
  settings: Record<string, string>;
}

export interface UsageApiAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Validates settings without fetching data. */
  validateConfig(config: UsageApiAdapterConfig): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Yields usage records for the window, in pages; records use the same columns as uploads. */
  fetch(config: UsageApiAdapterConfig, window: { from: Date; to: Date }): AsyncIterable<RawRecord[]>;
}

/** Registered API adapters. Empty until a provider adapter is implemented. */
export const USAGE_API_ADAPTERS: Record<string, UsageApiAdapter> = {};

export function getUsageApiAdapter(id: string): UsageApiAdapter | null {
  return USAGE_API_ADAPTERS[id] ?? null;
}
