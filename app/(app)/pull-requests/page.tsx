import type { Metadata } from "next";
import Link from "next/link";
import { PullRequestsTable } from "@/components/pull-requests/pull-requests-table";
import { AccessDenied } from "@/components/shared/access-denied";
import { PageHeader } from "@/components/shared/page-header";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { PULL_REQUEST_STATUSES, PULL_REQUEST_STATUS_LABELS, type PullRequestStatus } from "@/domain/models/pull-request";
import { getNavItem } from "@/lib/navigation";
import { toPullRequestView } from "@/lib/pull-requests/view";
import { loadRepositoryIndex } from "@/lib/dashboard/queries";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Pull Requests" };

const TABS: (PullRequestStatus | "all")[] = ["all", ...PULL_REQUEST_STATUSES];

export default async function PullRequestsPage({ searchParams }: PageProps<"/pull-requests">) {
  const item = getNavItem("/pull-requests");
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
  const params = await searchParams;
  const raw = params.status;
  const status = typeof raw === "string" && (PULL_REQUEST_STATUSES as readonly string[]).includes(raw) ? (raw as PullRequestStatus) : null;

  // Refresh open PRs not synced for 5 minutes (best effort; errors never block the page).
  await services.pullRequests.syncStale(orgId).catch((error: unknown) =>
    jsonConsoleLogger.log({ severity: "WARNING", message: "Pull request sync failed", organizationId: orgId, error: String(error) }),
  );
  const [page, index] = await Promise.all([
    services.repos.pullRequests.listFiltered(orgId, status ? { status } : {}, { limit: 100 }),
    loadRepositoryIndex(services, orgId),
  ]);
  // Simulated pull requests left by the removed demo mode are never shown.
  const rows = page.items.filter((p) => !index.legacyDemoIds.has(p.data.repositoryId)).map((p) => toPullRequestView(p.id, p.data));

  return (
    <div className="space-y-6">
      <PageHeader
        title={item.title}
        description="Cleanup pull requests opened after explicit approval. Statuses sync from GitHub; merging resolves the finding."
      />
      <nav aria-label="Filter by status" className="flex flex-wrap gap-1">
        {TABS.map((tab) => {
          const active = (tab === "all" && !status) || tab === status;
          return (
            <Link
              key={tab}
              href={tab === "all" ? "/pull-requests" : `/pull-requests?status=${tab}`}
              aria-current={active ? "page" : undefined}
              className={cn("rounded-md px-3 py-1.5 text-sm", active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}
            >
              {tab === "all" ? "All" : PULL_REQUEST_STATUS_LABELS[tab]}
            </Link>
          );
        })}
      </nav>
      <PullRequestsTable rows={rows} />
    </div>
  );
}
