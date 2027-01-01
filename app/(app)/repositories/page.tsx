import { CircleAlertIcon, CircleCheckIcon, FolderGit2Icon } from "lucide-react";
import type { Metadata } from "next";
import { GitHubConnectionCard } from "@/components/repositories/github-connection-card";
import { GitHubRepositoryPicker } from "@/components/repositories/github-repository-picker";
import { currentGitHubSession, currentInstallationChoice } from "@/lib/server/github-session";
import { RepositoriesTable, type RepositoryRow } from "@/components/repositories/repositories-table";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConnectGitHubDialog } from "@/components/repositories/connect-github-dialog";
import {
  GITHUB_CALLBACK_CATEGORY_LABELS,
  GITHUB_CALLBACK_ERROR_CATEGORIES,
  GITHUB_CALLBACK_ERRORS,
  isGitHubCallbackError,
} from "@/lib/integrations/github/callback-errors";
import { githubConnectionState } from "@/lib/integrations/github/connection-state";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { GitHubInstallationChooser } from "@/components/repositories/github-installation-chooser";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices } from "@/lib/server/services";
import { getIntegrationService } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Repositories" };

export default async function RepositoriesPage({ searchParams }: PageProps<"/repositories">) {
  const item = getNavItem("/repositories");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "repositories.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="repositories.read" />
      </div>
    );
  }

  const orgId = workspace.active.organization.id;
  const { github, github_error: githubError } = await searchParams;
  const [page, connection, githubSession, myGitHub, installationChoice] = await Promise.all([
    getDomainServices().repos.repositories.listFiltered(orgId, {}, "name", { limit: 100 }),
    githubConnectionState(orgId),
    currentGitHubSession(workspace.user.uid, orgId),
    getIntegrationService().myGitHubConnection(toActor(workspace.user), orgId),
    // Sealed for this Firebase user and organization only.
    currentInstallationChoice(workspace.user.uid, orgId),
  ]);
  const canImport = canInWorkspace(workspace, "repositories.import");
  const canScan = canInWorkspace(workspace, "scans.run");
  const visible = page.items.filter((r) => !isLegacyDemoRepository(r.data));
  // Latest scan of each repository (this organization's scans only), for its status in the list.
  const lastScans = new Map(
    (
      await Promise.all(
        visible.map(async (r) => (r.data.lastScanId ? await getDomainServices().repos.scans.get(orgId, r.data.lastScanId) : null)),
      )
    )
      .filter((s) => s !== null)
      .map((s) => [s.id, { id: s.id, stage: s.data.currentStage, status: s.data.status }] as const),
  );
  // The picker needs this member's own live GitHub session, for this organization's linked installation.
  const picker = canImport && connection.kind === "connected" && githubSession ? githubSession : null;

  // The removed demo mode's sample repository is never listed (its record is kept, not deleted).
  const rows: RepositoryRow[] = visible.map(({ id, data: repo }) => ({
    id,
    name: repo.name,
    owner: repo.owner,
    fullName: repo.fullName,
    visibility: repo.visibility,
    defaultBranch: repo.defaultBranch,
    trackedBranches: repo.trackedBranches,
    languages: repo.languages,
    status: repo.status,
    lastScanAt: repo.lastScanAt?.toISOString() ?? null,
    lastScan: repo.lastScanId ? (lastScans.get(repo.lastScanId) ?? null) : null,
  }));

  return (
    <div className="space-y-6">
      <PageHeader title={item.title} description={item.description} />

      {github === "connected" && (
        <Alert>
          <CircleCheckIcon aria-hidden />
          <AlertDescription>GitHub connected. Add the repositories you want to analyse.</AlertDescription>
        </Alert>
      )}
      {github === "requested" && (
        <Alert>
          <CircleCheckIcon aria-hidden />
          <AlertDescription>
            Installation requested. A GitHub organization owner must approve it, then connect again here.
          </AlertDescription>
        </Alert>
      )}
      {isGitHubCallbackError(githubError) && (
        <Alert variant="destructive" role="alert">
          <CircleAlertIcon aria-hidden />
          <AlertDescription className="space-y-2">
            {/* Only fixed messages are shown; the server log has the step and GitHub's status. */}
            <p className="font-medium">{GITHUB_CALLBACK_CATEGORY_LABELS[GITHUB_CALLBACK_ERROR_CATEGORIES[githubError]]}</p>
            <p>{GITHUB_CALLBACK_ERRORS[githubError]}</p>
            {canImport && connection.kind !== "not_configured" && <ConnectGitHubDialog triggerLabel="Retry" variant="outline" />}
          </AlertDescription>
        </Alert>
      )}

      <GitHubConnectionCard
        state={connection}
        hasGitHubSession={picker !== null}
        myGitHub={myGitHub ? { githubLogin: myGitHub.githubLogin, status: myGitHub.status, lastVerifiedAt: myGitHub.lastVerifiedAt.toISOString() } : null}
      />

      {installationChoice && connection.kind !== "connected" && canInWorkspace(workspace, "integrations.manage") && (
        <GitHubInstallationChooser githubLogin={installationChoice.githubLogin} candidates={installationChoice.candidates} />
      )}

      {picker && <GitHubRepositoryPicker key={`${picker.githubUserId}:${picker.exp}`} githubLogin={picker.githubLogin} />}

      {rows.length ? (
        <RepositoriesTable rows={rows} now={new Date()} canScan={canScan} />
      ) : (
        <EmptyState
          icon={FolderGit2Icon}
          title="No repositories imported"
          description={
            connection.kind === "connected"
              ? canImport
                ? picker
                  ? "Choose repositories above and import them."
                  : "Use “Add repositories” to sign in with GitHub and choose which repositories to analyse."
                : "A maintainer or admin can import repositories with their own GitHub account."
              : "Connect GitHub to start adding repositories."
          }
        />
      )}
    </div>
  );
}
