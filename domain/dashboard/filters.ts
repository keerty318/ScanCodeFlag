import { z } from "zod";
import { RISK_LEVELS, type RiskLevel } from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { FINDING_STATUSES, type FindingStatus } from "@/domain/models/finding";

/**
 * Filtering, sorting and pagination for /flags and /findings. Filters come
 * from URL search params, so parsing never throws: an invalid value falls back
 * to "no filter" (`.catch`). Everything here is pure and works on plain rows.
 */

export type HealthClassification = (typeof HEALTH_CLASSIFICATIONS)[number];

export const LAST_USAGE_FILTERS = ["any", "7d", "30d", "90d", "not_30d", "not_90d", "never"] as const;
export type LastUsageFilter = (typeof LAST_USAGE_FILTERS)[number];
export const LAST_USAGE_LABELS: Record<LastUsageFilter, string> = {
  any: "Any time",
  "7d": "Used in the last 7 days",
  "30d": "Used in the last 30 days",
  "90d": "Used in the last 90 days",
  not_30d: "Not used for 30+ days",
  not_90d: "Not used for 90+ days",
  never: "No usage recorded",
};

export const SORTS = ["risk", "score", "last_usage", "references", "recent_scan"] as const;
export type SortKey = (typeof SORTS)[number];
export const SORT_LABELS: Record<SortKey, string> = {
  risk: "Highest risk",
  score: "Highest score",
  last_usage: "Least recently used",
  references: "Most references",
  recent_scan: "Most recently scanned",
};

/** "actionable" = open, reviewed, approved, or snoozed past its date. */
export const STATUS_FILTERS = ["actionable", "all", ...FINDING_STATUSES] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || undefined)
    .optional()
    .catch(undefined);
const optionalScore = z.coerce.number().int().min(0).max(100).optional().catch(undefined);

export const listFiltersSchema = z.object({
  q: optionalText(100),
  repository: optionalText(128),
  branch: optionalText(255),
  environment: optionalText(64),
  classification: z.enum(HEALTH_CLASSIFICATIONS).optional().catch(undefined),
  risk: z.enum(RISK_LEVELS).optional().catch(undefined),
  scoreMin: optionalScore,
  scoreMax: optionalScore,
  lastUsage: z.enum(LAST_USAGE_FILTERS).default("any").catch("any"),
  language: optionalText(20),
  method: optionalText(100),
  status: z.enum(STATUS_FILTERS).default("actionable").catch("actionable"),
  sort: z.enum(SORTS).default("risk").catch("risk"),
  page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1),
});
export type ListFilters = z.output<typeof listFiltersSchema>;

export type SearchParams = Record<string, string | string[] | undefined>;

export function parseListFilters(params: SearchParams): ListFilters {
  const single = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
  return listFiltersSchema.parse(single);
}

/** Search params for links: drops defaults and empty values; `page` resets unless given. */
export function filtersToSearchParams(filters: Partial<ListFilters>): URLSearchParams {
  const defaults: Partial<Record<keyof ListFilters, unknown>> = { lastUsage: "any", status: "actionable", sort: "risk", page: 1 };
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === "" || defaults[key as keyof ListFilters] === value) continue;
    out.set(key, String(value));
  }
  return out;
}

/** The fields filters and sorts look at; both flag and finding rows map onto it. */
export interface FilterableRow {
  key: string;
  repositoryIds: readonly string[];
  branches: readonly string[];
  environments: readonly string[];
  classification: HealthClassification;
  risk: RiskLevel;
  score: number;
  lastUsageDate: string | null;
  languages: readonly string[];
  detectionMethods: readonly string[];
  referenceCount: number;
  lastScanAt: string | null;
  status?: FindingStatus;
  snoozedUntil?: string | null;
}

const DAY_MS = 24 * 3600 * 1000;

export function matchesLastUsage(lastUsageDate: string | null, filter: LastUsageFilter, now: Date): boolean {
  if (filter === "any") return true;
  if (filter === "never") return lastUsageDate === null;
  if (lastUsageDate === null) return filter === "not_30d" || filter === "not_90d";
  const age = (now.getTime() - new Date(lastUsageDate).getTime()) / DAY_MS;
  switch (filter) {
    case "7d":
      return age <= 7;
    case "30d":
      return age <= 30;
    case "90d":
      return age <= 90;
    case "not_30d":
      return age > 30;
    case "not_90d":
      return age > 90;
  }
}

export function isActionable(row: Pick<FilterableRow, "status" | "snoozedUntil">, now: Date): boolean {
  switch (row.status) {
    case undefined:
    case "open":
    case "reviewed":
    case "approved":
      return true;
    case "snoozed":
      return !row.snoozedUntil || new Date(row.snoozedUntil) <= now;
    default:
      return false;
  }
}

function matchesStatus(row: FilterableRow, status: StatusFilter, now: Date): boolean {
  if (row.status === undefined || status === "all") return true;
  if (status === "actionable") return isActionable(row, now);
  return row.status === status;
}

export function applyFilters<T extends FilterableRow>(rows: readonly T[], f: ListFilters, now: Date): T[] {
  const q = f.q?.toLowerCase();
  return rows.filter(
    (r) =>
      (!q || r.key.toLowerCase().includes(q)) &&
      (!f.repository || r.repositoryIds.includes(f.repository)) &&
      (!f.branch || r.branches.includes(f.branch)) &&
      (!f.environment || r.environments.includes(f.environment)) &&
      (!f.classification || r.classification === f.classification) &&
      (!f.risk || r.risk === f.risk) &&
      (f.scoreMin === undefined || r.score >= f.scoreMin) &&
      (f.scoreMax === undefined || r.score <= f.scoreMax) &&
      matchesLastUsage(r.lastUsageDate, f.lastUsage, now) &&
      (!f.language || r.languages.includes(f.language)) &&
      (!f.method || r.detectionMethods.includes(f.method)) &&
      matchesStatus(r, f.status, now),
  );
}

export const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

const time = (iso: string | null) => (iso ? new Date(iso).getTime() : null);

/** Stable sort with the key as the final tie-breaker. */
export function sortRows<T extends FilterableRow>(rows: readonly T[], sort: SortKey): T[] {
  const compare: Record<SortKey, (a: T, b: T) => number> = {
    risk: (a, b) => RISK_RANK[b.risk] - RISK_RANK[a.risk] || b.score - a.score,
    score: (a, b) => b.score - a.score || RISK_RANK[b.risk] - RISK_RANK[a.risk],
    // Never-used first, then the oldest last use.
    last_usage: (a, b) => (time(a.lastUsageDate) ?? -Infinity) - (time(b.lastUsageDate) ?? -Infinity),
    references: (a, b) => b.referenceCount - a.referenceCount,
    // Most recent first; never scanned last.
    recent_scan: (a, b) => (time(b.lastScanAt) ?? -Infinity) - (time(a.lastScanAt) ?? -Infinity),
  };
  return [...rows].sort((a, b) => compare[sort](a, b) || a.key.localeCompare(b.key));
}

export interface PageResult<T> {
  items: T[];
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
}

export function paginate<T>(rows: readonly T[], page: number, pageSize = 25): PageResult<T> {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(Math.max(1, page), pageCount);
  return {
    items: rows.slice((current - 1) * pageSize, current * pageSize),
    page: current,
    pageCount,
    total: rows.length,
    pageSize,
  };
}

export interface FacetOptions {
  repositories: string[];
  branches: string[];
  environments: string[];
  languages: string[];
  methods: string[];
}

/** Distinct values present in the data, for filter dropdowns. */
export function facetOptions(rows: readonly FilterableRow[]): FacetOptions {
  const collect = (pick: (r: FilterableRow) => readonly string[]) => [...new Set(rows.flatMap(pick))].sort();
  return {
    repositories: collect((r) => r.repositoryIds),
    branches: collect((r) => r.branches),
    environments: collect((r) => r.environments),
    languages: collect((r) => r.languages),
    methods: collect((r) => r.detectionMethods),
  };
}

/** Filter + sort + paginate in one call. */
export function queryRows<T extends FilterableRow>(rows: readonly T[], filters: ListFilters, now: Date, pageSize = 25) {
  return paginate(sortRows(applyFilters(rows, filters, now), filters.sort), filters.page, pageSize);
}
