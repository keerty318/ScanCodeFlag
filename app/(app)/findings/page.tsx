import type { Metadata } from "next";
import { FilterBar } from "@/components/filters/filter-bar";
import { FindingsTable } from "@/components/findings/findings-table";
import { AccessDenied } from "@/components/shared/access-denied";
import { PageHeader } from "@/components/shared/page-header";
import { Pagination } from "@/components/shared/pagination";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { facetOptions, filtersToSearchParams, parseListFilters, queryRows } from "@/domain/dashboard/filters";
import { LIST_CAP, loadFindingRows, loadRepositoryNames } from "@/lib/dashboard/queries";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Findings" };

export default async function FindingsPage({ searchParams }: PageProps<"/findings">) {
  const item = getNavItem("/findings");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "findings.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="findings.read" />
      </div>
    );
  }
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const filters = parseListFilters(await searchParams);
  const now = new Date();
  const names = await loadRepositoryNames(services, orgId);
  const { rows, truncated } = await loadFindingRows(services, orgId, names);
  const result = queryRows(rows, filters, now);

  return (
    <div className="space-y-6">
      <PageHeader title={item.title} description="Stale, unused and risky flags found by deterministic analysis. Review, snooze, ignore or approve cleanup." />
      <FilterBar
        fields={["q", "sort", "status", "repository", "branch", "environment", "classification", "risk", "lastUsage", "language", "method", "score"]}
        facets={facetOptions(rows)}
        repositoryNames={Object.fromEntries(names)}
      />
      {truncated && (
        <Alert>
          <AlertDescription>Showing the top {LIST_CAP.toLocaleString("en")} findings by score. Narrow the scope with filters for older ones.</AlertDescription>
        </Alert>
      )}
      <FindingsTable
        rows={result.items}
        now={now}
        emptyTitle={rows.length ? "No findings match" : "No findings yet"}
        emptyDescription={rows.length ? "Try clearing some filters or choose “All statuses”." : "Findings appear after a scan detects stale, unused or risky flags."}
      />
      <Pagination basePath="/findings" params={filtersToSearchParams({ ...filters, page: 1 })} page={result.page} pageCount={result.pageCount} total={result.total} pageSize={result.pageSize} />
    </div>
  );
}
