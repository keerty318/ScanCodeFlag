import type { Metadata } from "next";
import { LiveScansList } from "@/components/scans/scans-list";
import { StartScanDialog } from "@/components/scans/start-scan-dialog";
import { AccessDenied } from "@/components/shared/access-denied";
import { PageHeader } from "@/components/shared/page-header";
import { isLegacyDemoRepository, legacyDemoRepositoryIds } from "@/domain/legacy/demo-records";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { getNavItem } from "@/lib/navigation";
import { toScanView } from "@/lib/scans/view";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Scans" };

export default async function ScansPage() {
  const item = getNavItem("/scans");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "scans.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="scans.read" />
      </div>
    );
  }
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();

  // Resume scans whose background step was lost (best effort; duplicates are ignored).
  await services.scans.recoverStaleScans(orgId).catch((error: unknown) =>
    jsonConsoleLogger.log({ severity: "WARNING", message: "Stale scan recovery failed", organizationId: orgId, error: String(error) }),
  );

  const [scans, index] = await Promise.all([
    services.repos.scans.list(orgId, { sort: { field: "createdAt", direction: "desc" }, limit: 50 }),
    // All repositories (including disconnected), so older scans are still classified correctly.
    services.repos.repositories.listFiltered(orgId, {}, "name", { limit: 100 }),
  ]);
  // Scans of the removed demo mode's sample repository are never shown or offered.
  const legacyDemoIds = legacyDemoRepositoryIds(index.items);
  const scannable = index.items.filter((r) => r.data.status === "active" && !isLegacyDemoRepository(r.data));
  const visibleScans = scans.items.filter(({ data }) => !legacyDemoIds.has(data.repositoryId));

  return (
    <div className="space-y-6">
      <PageHeader
        title={item.title}
        description="Scans run in the background; progress updates live."
        actions={
          canInWorkspace(workspace, "scans.run") ? (
            <StartScanDialog
              repositories={scannable.map(({ id, data }) => ({
                id,
                fullName: data.fullName,
                defaultBranch: data.defaultBranch,
                trackedBranches: data.trackedBranches,
              }))}
            />
          ) : undefined
        }
      />
      <LiveScansList initial={visibleScans.map(({ id, data }) => toScanView(id, data))} hiddenRepositoryIds={[...legacyDemoIds]} />
    </div>
  );
}
