import "server-only";
import { isLegacyDemoFlag, legacyDemoRepositoryIds } from "@/domain/legacy/demo-records";
import { computeDashboardMetrics, buildClassificationTrend, type DashboardMetrics, type TrendPoint } from "@/domain/dashboard/metrics";
import type { DomainServices } from "@/domain/services";
import { toFindingRow, toFlagRow, type FindingRow, type FlagRow } from "@/lib/dashboard/views";
import { toScanView, type ScanView } from "@/lib/scans/view";

/**
 * Server-side loaders for the dashboard, /flags and /findings. Lists are read
 * in full up to LIST_CAP and then filtered/sorted in memory by the pure
 * functions in domain/dashboard. Any combination of filters works without a
 * composite index per combination; `truncated` is surfaced in the UI.
 *
 * Records left by the removed demo mode are excluded here, so no view ever
 * shows them (they stay in the database; see domain/legacy/demo-records.ts).
 */
export const LIST_CAP = 2000;

const HIDDEN_FLAG_STATES = new Set(["removed", "archived"]);

export interface RepositoryIndex {
  names: Map<string, string>;
  /** Legacy demo-mode repositories: their data is never shown. */
  legacyDemoIds: Set<string>;
}

export async function loadRepositoryIndex(services: DomainServices, orgId: string): Promise<RepositoryIndex> {
  const page = await services.repos.repositories.listFiltered(orgId, {}, "name", { limit: 100 });
  const legacyDemoIds = legacyDemoRepositoryIds(page.items);
  return {
    names: new Map(page.items.filter((r) => !legacyDemoIds.has(r.id)).map((r) => [r.id, r.data.fullName])),
    legacyDemoIds,
  };
}

export async function loadRepositoryNames(services: DomainServices, orgId: string): Promise<Map<string, string>> {
  return (await loadRepositoryIndex(services, orgId)).names;
}

export async function loadFlagRows(services: DomainServices, orgId: string, index?: RepositoryIndex): Promise<{ rows: FlagRow[]; truncated: boolean }> {
  const [{ items, truncated }, repos] = await Promise.all([
    services.repos.flags.listAll(orgId, { sort: { field: "score", direction: "desc" } }, LIST_CAP),
    index ?? loadRepositoryIndex(services, orgId),
  ]);
  return {
    rows: items
      .filter((f) => !HIDDEN_FLAG_STATES.has(f.data.status) && !isLegacyDemoFlag(f.data.key, f.data.repositoryIds, repos.legacyDemoIds))
      .map((f) => toFlagRow(f.id, f.data)),
    truncated,
  };
}

export async function loadFindingRows(
  services: DomainServices,
  orgId: string,
  names: Map<string, string>,
  legacyDemoIds?: ReadonlySet<string>,
): Promise<{ rows: FindingRow[]; truncated: boolean }> {
  const [{ items, truncated }, demo] = await Promise.all([
    services.repos.findings.listAll(orgId, { sort: { field: "score", direction: "desc" } }, LIST_CAP),
    legacyDemoIds ?? loadRepositoryIndex(services, orgId).then((i) => i.legacyDemoIds),
  ]);
  return {
    rows: items
      .filter((f) => !demo.has(f.data.repositoryId))
      .map((f) => toFindingRow(f.id, f.data, names.get(f.data.repositoryId) ?? f.data.repositoryId)),
    truncated,
  };
}

export interface RecentPullRequest {
  id: string;
  title: string;
  repositoryFullName: string;
  status: string;
  externalUrl: string | null;
  createdAt: string;
}

export interface DashboardData {
  metrics: DashboardMetrics;
  trend: TrendPoint[];
  latestScan: ScanView | null;
  recentPullRequests: RecentPullRequest[];
  topFindings: FindingRow[];
  flagRows: FlagRow[];
  findingRows: FindingRow[];
  truncated: boolean;
}

/** Dashboard data, optionally scoped to one repository and/or branch. */
export async function loadDashboard(
  services: DomainServices,
  orgId: string,
  scope: { repository?: string; branch?: string },
  now: Date,
): Promise<DashboardData> {
  const index = await loadRepositoryIndex(services, orgId);
  const names = index.names;
  const [flags, findings, scans, prs] = await Promise.all([
    loadFlagRows(services, orgId, index),
    loadFindingRows(services, orgId, names, index.legacyDemoIds),
    services.repos.scans.list(orgId, { sort: { field: "createdAt", direction: "desc" }, limit: 100 }),
    services.repos.pullRequests.listFiltered(orgId, {}, { limit: 20 }),
  ]);
  const inScope = (repositoryIds: readonly string[], branches: readonly string[]) =>
    (!scope.repository || repositoryIds.includes(scope.repository)) &&
    (!scope.branch || branches.includes(scope.branch)) &&
    !(repositoryIds.length > 0 && repositoryIds.every((id) => index.legacyDemoIds.has(id)));
  const flagRows = flags.rows.filter((r) => inScope(r.repositoryIds, r.branches));
  const findingRows = findings.rows.filter((r) => inScope(r.repositoryIds, r.branches));
  const scanViews = scans.items
    .map((s) => toScanView(s.id, s.data))
    .filter((s) => inScope([s.repositoryId], [s.branch]));

  return {
    metrics: computeDashboardMetrics(flagRows, findingRows, now),
    trend: buildClassificationTrend(
      scans.items
        .filter((s) => inScope([s.data.repositoryId], [s.data.branch]))
        .map((s) => ({ repositoryId: s.data.repositoryId, branch: s.data.branch, completedAt: s.data.completedAt?.toISOString() ?? null, summary: s.data.summary })),
      now,
    ),
    latestScan: scanViews[0] ?? null,
    recentPullRequests: prs.items
      .filter((p) => (!scope.repository || p.data.repositoryId === scope.repository) && !index.legacyDemoIds.has(p.data.repositoryId))
      .slice(0, 5)
      .map((p) => ({
        id: p.id,
        title: p.data.title,
        repositoryFullName: p.data.repositoryFullName,
        status: p.data.status,
        externalUrl: p.data.externalUrl,
        createdAt: p.data.createdAt.toISOString(),
      })),
    topFindings: findingRows
      .filter((f) => f.status === "open" || f.status === "reviewed")
      .sort((a, b) => b.score - a.score)
      .slice(0, 5),
    flagRows,
    findingRows,
    truncated: flags.truncated || findings.truncated,
  };
}
