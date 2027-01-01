import type { Metadata } from "next";
import { FilterBar } from "@/components/filters/filter-bar";
import { FlagsTable } from "@/components/flags/flags-table";
import { AccessDenied } from "@/components/shared/access-denied";
import { PageHeader } from "@/components/shared/page-header";
import { Pagination } from "@/components/shared/pagination";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { facetOptions, filtersToSearchParams, parseListFilters, queryRows } from "@/domain/dashboard/filters";
import { LIST_CAP, loadFlagRows, loadRepositoryNames } from "@/lib/dashboard/queries";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Flags" };

export default async function FlagsPage({ searchParams }: PageProps<"/flags">) {
  const item = getNavItem("/flags");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "flags.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="flags.read" />
      </div>
    );
  }
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const filters = parseListFilters(await searchParams);
  const now = new Date();
  const [names, { rows, truncated }] = await Promise.all([loadRepositoryNames(services, orgId), loadFlagRows(services, orgId)]);
  const result = queryRows(rows, filters, now);
  const repositoryNames = Object.fromEntries(names);

  return (
    <div className="space-y-6">
      <PageHeader title={item.title} description="Every feature flag found in code or usage data, with its latest deterministic health." />
      <FilterBar
        fields={["q", "sort", "repository", "branch", "environment", "classification", "risk", "lastUsage", "language", "method", "score"]}
        facets={facetOptions(rows)}
        repositoryNames={repositoryNames}
      />
      {truncated && (
        <Alert>
          <AlertDescription>Showing the top {LIST_CAP.toLocaleString("en")} flags by score.</AlertDescription>
        </Alert>
      )}
      <FlagsTable rows={result.items} now={now} repositoryNames={repositoryNames} />
      <Pagination basePath="/flags" params={filtersToSearchParams({ ...filters, page: 1 })} page={result.page} pageCount={result.pageCount} total={result.total} pageSize={result.pageSize} />
    </div>
  );
}
