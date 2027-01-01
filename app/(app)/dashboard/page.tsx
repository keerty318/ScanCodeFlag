import {
  ActivityIcon,
  ArchiveXIcon,
  ArrowRightIcon,
  FlagIcon,
  GitPullRequestIcon,
  HourglassIcon,
  ShieldAlertIcon,
  SparklesIcon,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { MetricCard } from "@/components/dashboard/metric-card";
import { ClassificationDistribution, TrendChart } from "@/components/dashboard/trend-chart";
import { FilterBar } from "@/components/filters/filter-bar";
import { FindingsTable } from "@/components/findings/findings-table";
import { ScanStatusBadge } from "@/components/scans/scan-status-badge";
import { ProgressBar } from "@/components/scans/scan-progress";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PULL_REQUEST_STATUS_LABELS, type PullRequestStatus } from "@/domain/models/pull-request";
import { facetOptions, filtersToSearchParams, isActionable, parseListFilters, sortRows, type ListFilters } from "@/domain/dashboard/filters";
import { loadDashboard, loadRepositoryNames } from "@/lib/dashboard/queries";
import { formatRelative } from "@/lib/format";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Dashboard" };


export default async function DashboardPage({ searchParams }: PageProps<"/dashboard">) {
  const item = getNavItem("/dashboard");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "dashboard.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="dashboard.read" />
      </div>
    );
  }
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const filters = parseListFilters(await searchParams);
  const now = new Date();
  const [data, names] = await Promise.all([
    loadDashboard(services, orgId, { repository: filters.repository, branch: filters.branch }, now),
    loadRepositoryNames(services, orgId),
  ]);
  const { metrics } = data;
  // Carry the dashboard's scope into the lists it links to.
  const link = (path: string, extra: Partial<ListFilters>) => {
    const qs = filtersToSearchParams({ repository: filters.repository, branch: filters.branch, ...extra }).toString();
    return qs ? `${path}?${qs}` : path;
  };

  if (metrics.totalFlags === 0 && !data.latestScan && !filters.repository && !filters.branch) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} description={item.description} />
        <EmptyState
          icon={FlagIcon}
          title="No data to summarize yet"
          description="Connect a repository and run a scan. Flag counts, staleness trends and cleanup opportunities appear here."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button asChild>
                <Link href="/repositories">Connect a repository</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link href="/scans">Go to scans</Link>
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={item.title}
        description="Feature-flag health across your repositories."
      />

      <FilterBar
        fields={["repository", "branch"]}
        facets={facetOptions([...data.flagRows, ...data.findingRows])}
        repositoryNames={Object.fromEntries(names)}
      />

      {data.truncated && (
        <Alert>
          <AlertDescription>Large organization: metrics cover the first 2,000 flags and findings by score.</AlertDescription>
        </Alert>
      )}

      <section aria-label="Key metrics" className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        <MetricCard label="Total flags" value={metrics.totalFlags} icon={FlagIcon} href={link("/flags", {})} />
        <MetricCard
          label="Active"
          value={metrics.byClassification.active}
          icon={ActivityIcon}
          tone="text-emerald-600 dark:text-emerald-400"
          href={link("/flags", { classification: "active" })}
        />
        <MetricCard
          label="Possibly stale"
          value={metrics.byClassification.possibly_stale}
          icon={HourglassIcon}
          tone="text-amber-600 dark:text-amber-400"
          href={link("/flags", { classification: "possibly_stale" })}
        />
        <MetricCard
          label="Abandoned"
          value={metrics.byClassification.abandoned}
          icon={ArchiveXIcon}
          tone="text-orange-600 dark:text-orange-400"
          href={link("/flags", { classification: "abandoned" })}
        />
        <MetricCard
          label="High risk"
          value={metrics.highRisk}
          icon={ShieldAlertIcon}
          tone="text-red-600 dark:text-red-400"
          hint="High Risk class or high/critical risk"
          href={link("/flags", { sort: "risk" })}
        />
        <MetricCard
          label="Cleanup opportunities"
          value={metrics.cleanupOpportunities}
          icon={SparklesIcon}
          tone="text-primary"
          hint={`${metrics.approvedCleanups} approved`}
          href={link("/findings", {})}
        />
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Classification trend</CardTitle>
            <CardDescription>Last 30 days, from completed scans</CardDescription>
          </CardHeader>
          <CardContent>
            <TrendChart points={data.trend} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Current distribution</CardTitle>
            <CardDescription>{metrics.totalFlags.toLocaleString("en")} flags</CardDescription>
          </CardHeader>
          <CardContent>
            <ClassificationDistribution counts={metrics.byClassification} total={metrics.totalFlags} />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Latest scan</CardTitle>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/scans">
                  All scans <ArrowRightIcon aria-hidden />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {data.latestScan ? (
              <Link href={`/scans/${data.latestScan.id}`} className="hover:bg-muted/40 block space-y-3 rounded-lg border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{data.latestScan.repositoryFullName}</span>
                  <ScanStatusBadge stage={data.latestScan.currentStage} status={data.latestScan.status} />
                </div>
                <ProgressBar value={data.latestScan.progress} label="Latest scan progress" />
                <dl className="grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <dt className="text-muted-foreground">Flags</dt>
                    <dd className="font-medium tabular-nums">{data.latestScan.flagsDetected}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Findings</dt>
                    <dd className="font-medium tabular-nums">{data.latestScan.findingsGenerated}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Started</dt>
                    <dd className="font-medium">{formatRelative(data.latestScan.startedAt ?? data.latestScan.createdAt, now)}</dd>
                  </div>
                </dl>
              </Link>
            ) : (
              <p className="text-muted-foreground text-sm">No scans yet.</p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent pull requests</CardTitle>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/pull-requests">
                  All <ArrowRightIcon aria-hidden />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {data.recentPullRequests.length ? (
              <ul className="divide-y">
                {data.recentPullRequests.map((pr) => (
                  <li key={pr.id} className="flex items-start gap-3 py-2">
                    <GitPullRequestIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{pr.title}</p>
                      <p className="text-muted-foreground truncate text-xs">
                        {pr.repositoryFullName} · {formatRelative(pr.createdAt, now)}
                      </p>
                    </div>
                    <Badge variant="outline">{PULL_REQUEST_STATUS_LABELS[pr.status as PullRequestStatus] ?? pr.status}</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">No cleanup pull requests yet. They are only created after explicit approval.</p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Findings needing attention</CardTitle>
            <CardDescription>{metrics.openFindings} open or in review</CardDescription>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href={link("/findings", { sort: "score" })}>
                  All <ArrowRightIcon aria-hidden />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {data.topFindings.length ? (
              <ul className="divide-y">
                {data.topFindings.map((f) => (
                  <li key={f.id}>
                    <Link href={`/findings/${f.id}`} className="hover:bg-muted/40 -mx-2 flex items-center justify-between gap-2 rounded-md px-2 py-2">
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-sm">{f.key}</span>
                        <span className="text-muted-foreground block truncate text-xs">{f.repositoryName}</span>
                      </span>
                      <span className="text-sm font-medium tabular-nums">{Math.round(f.score)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">Nothing needs attention right now.</p>
            )}
          </CardContent>
        </Card>
      </div>

      <section aria-labelledby="highest-risk" className="space-y-3">
        <h2 id="highest-risk" className="text-lg font-semibold">
          Highest-risk findings
        </h2>
        <FindingsTable
          rows={sortRows(
            data.findingRows.filter((f) => isActionable(f, now)),
            "risk",
          ).slice(0, 8)}
          now={now}
          compact
          emptyTitle="No open findings"
          emptyDescription="Findings appear after a scan detects stale or risky flags."
        />
      </section>
    </div>
  );
}
