import { ArrowLeftIcon, CircleAlertIcon, ExternalLinkIcon, GitBranchIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LanguageBar } from "@/components/repositories/language-bar";
import { BranchesTable } from "@/components/repositories/branches-table";
import { RepositoryActions } from "@/components/repositories/repository-actions";
import { RepositoryStatusBadge } from "@/components/repositories/repository-status-badge";
import { StartScanDialog } from "@/components/scans/start-scan-dialog";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { AccessDenied } from "@/components/shared/access-denied";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isServiceError } from "@/domain/organizations/errors";
import type { ProviderBranch } from "@/domain/integrations/repository-provider";
import { formatDate, formatRelative } from "@/lib/format";
import { getDomainServices, getIntegrationService } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Repository" };

const SCAN_STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export default async function RepositoryDetailPage({ params }: PageProps<"/repositories/[repositoryId]">) {
  const { repositoryId } = await params;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "repositories.read")) return <AccessDenied permission="repositories.read" />;

  const orgId = workspace.active.organization.id;
  const { repos } = getDomainServices();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(repositoryId)) notFound();
  const repo = await repos.repositories.get(orgId, repositoryId);
  // The removed demo mode's sample repository is never shown.
  if (!repo || isLegacyDemoRepository(repo.data)) notFound();
  const data = repo.data;

  const lastScan = await repos.scans.latestForRepository(orgId, repositoryId);

  // Live branches from GitHub; the page still renders if this fails (e.g. rate limit).
  let branches: ProviderBranch[] = [];
  let branchesTruncated = false;
  let branchError: string | null = null;
  if (data.status === "active") {
    try {
      const result = await getIntegrationService().listBranches(toActor(workspace.user), orgId, repositoryId);
      branches = result.branches;
      branchesTruncated = result.truncated;
    } catch (error) {
      branchError = isServiceError(error) ? error.message : "Couldn't load branches from GitHub.";
    }
  }
  const tracked = new Set([data.defaultBranch, ...data.trackedBranches]);
  const branchRows =
    branches.length > 0
      ? [...branches].sort((a, b) => Number(tracked.has(b.name)) - Number(tracked.has(a.name)) || a.name.localeCompare(b.name))
      : [...tracked].map((name) => ({ name, commitSha: "", protected: false }));

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/repositories">
          <ArrowLeftIcon aria-hidden /> Repositories
        </Link>
      </Button>

      <PageHeader
        title={data.fullName}
        description={`Connected ${formatDate(data.createdAt)} · ${data.visibility} repository`}
        actions={
          <>
            {data.url && (
              <Button variant="outline" asChild>
                <a href={data.url} target="_blank" rel="noopener noreferrer">
                  View on GitHub <ExternalLinkIcon aria-hidden />
                </a>
              </Button>
            )}
            {data.status === "active" && canInWorkspace(workspace, "scans.run") && (
              <StartScanDialog
                triggerLabel="Scan repository"
                repositories={[
                  {
                    id: repositoryId,
                    fullName: data.fullName,
                    defaultBranch: data.defaultBranch,
                    trackedBranches: data.trackedBranches,
                  },
                ]}
              />
            )}
            <RepositoryActions repositoryId={repositoryId} fullName={data.fullName} active={data.status === "active"} />
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader>
            <CardDescription>Status</CardDescription>
            <CardTitle>
              <RepositoryStatusBadge status={data.status} />
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Owner</CardDescription>
            <CardTitle className="truncate">{data.owner}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Default branch</CardDescription>
            <CardTitle className="flex items-center gap-1.5 font-mono text-base">
              <GitBranchIcon className="size-4" aria-hidden />
              {data.defaultBranch}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Last scan</CardDescription>
            <CardTitle className="text-base">
              {lastScan ? (
                <>
                  {formatRelative(lastScan.data.createdAt)}{" "}
                  <span className="text-muted-foreground text-sm font-normal">
                    · {SCAN_STATUS_LABEL[lastScan.data.status]}
                  </span>
                </>
              ) : (
                "Never scanned"
              )}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {data.status !== "active" && (
        <Alert>
          <CircleAlertIcon aria-hidden />
          <AlertDescription>
            This repository is {data.status}. It isn&apos;t scanned, and branch data isn&apos;t refreshed.
            {canInWorkspace(workspace, "integrations.manage") && " Reconnect it from the Repositories page."}
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Languages</CardTitle>
          <CardDescription>As reported by GitHub (bytes of code).</CardDescription>
        </CardHeader>
        <CardContent>
          <LanguageBar languages={data.languages} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Branches</CardTitle>
          <CardDescription>
            Tracked branches are analysed by scans.
            {branchesTruncated && " Showing the first 300 branches."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {branchError && (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden />
              <AlertDescription>{branchError} Showing tracked branches only.</AlertDescription>
            </Alert>
          )}
          <BranchesTable
            repositoryId={repositoryId}
            defaultBranch={data.defaultBranch}
            trackedBranches={data.trackedBranches}
            rows={branchRows}
            editable={
              canInWorkspace(workspace, "integrations.manage") &&
              data.status === "active" &&
              data.provider === "github" &&
              branches.length > 0 &&
              !branchError
            }
          />
        </CardContent>
      </Card>
    </div>
  );
}
