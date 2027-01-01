import { CircleAlertIcon, ScissorsIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { CodeFindingsTable } from "@/components/cleanup/code-findings-table";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CODE_FINDING_KINDS } from "@/domain/code-analysis/kinds";
import { isLegacyDemoRepository, legacyDemoRepositoryIds } from "@/domain/legacy/demo-records";
import { CODE_FINDING_KIND_LABELS, CODE_FINDING_STATUSES } from "@/domain/models/code-finding";
import { toCodeFindingView } from "@/lib/cleanup/view";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices, getIntegrationService } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Code Cleanup" };

const pick = (v: unknown, allowed: readonly string[]) => (typeof v === "string" && allowed.includes(v) ? v : null);

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <Card className="gap-1">
      <CardHeader className="gap-1">
        <CardDescription className="font-medium">{label}</CardDescription>
        <CardTitle className="text-3xl font-semibold tabular-nums">{value}</CardTitle>
        <p className="text-muted-foreground text-xs">{hint}</p>
      </CardHeader>
    </Card>
  );
}

const selectClass = "border-input bg-background h-9 rounded-md border px-2 text-sm";

export default async function CleanupPage({ searchParams }: PageProps<"/cleanup">) {
  const item = getNavItem("/cleanup");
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
  const filter = {
    repository: typeof params.repository === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(params.repository) ? params.repository : null,
    kind: pick(params.kind, CODE_FINDING_KINDS),
    status: pick(params.status, [...CODE_FINDING_STATUSES, "all"]) ?? "open",
    evidence: pick(params.evidence, ["actionable", "review"]),
  };

  const [repositories, integration, scans, findings] = await Promise.all([
    services.repos.repositories.listFiltered(orgId, {}, "name", { limit: 100 }),
    getIntegrationService().getIntegration(orgId),
    services.repos.scans.list(orgId, { sort: { field: "createdAt", direction: "desc" }, limit: 20 }),
    services.repos.codeFindings.listAll(orgId, { sort: { field: "confidence", direction: "desc" } }, 2000),
  ]);
  const legacy = legacyDemoRepositoryIds(repositories.items);
  const realRepos = repositories.items.filter((r) => !isLegacyDemoRepository(r.data) && r.data.status === "active");
  const realScans = scans.items.filter((s) => !legacy.has(s.data.repositoryId));
  const latest = realScans[0] ?? null;
  const latestFinished = realScans.find((s) => s.data.status === "completed" || s.data.status === "partially_completed") ?? null;
  const all = findings.items.filter((f) => !legacy.has(f.data.repositoryId));
  const rows = all
    .filter(
      (f) =>
        (!filter.repository || f.data.repositoryId === filter.repository) &&
        (!filter.kind || f.data.kind === filter.kind) &&
        (filter.status === "all" || f.data.status === filter.status) &&
        (!filter.evidence || (filter.evidence === "actionable" ? f.data.actionable : !f.data.actionable)),
    )
    .map((f) => toCodeFindingView(f.id, f.data));
  const open = all.filter((f) => f.data.status === "open");

  const header = (
    <PageHeader
      title={item.title}
      description="Unused imports, functions, constants, exports and files, and unreachable code, found by static analysis of JavaScript and TypeScript. Nothing changes in a repository until you accept a cleanup and a pull request is merged on GitHub."
    />
  );

  // Accurate empty states, from what actually exists.
  if (!all.length) {
    let state: { title: string; description: string; href: string; cta: string };
    if (integration?.data.status !== "active" && !realRepos.length) state = { title: "Connect GitHub to continue", description: "Code cleanup analyses repositories you authorize through the GitHub App.", href: "/repositories", cta: "Connect GitHub" };
    else if (!realRepos.length) state = { title: "No repositories have been imported", description: "Add a repository from your GitHub installation, then scan it.", href: "/repositories", cta: "Add a repository" };
    else if (!latest) state = { title: "No scans have been run", description: "Scan a repository to analyse its code.", href: "/scans", cta: "Start a scan" };
    else if (latest.data.status === "failed") state = { title: "The latest scan failed", description: `${latest.data.errors.at(-1)?.message ?? "Review the error and retry the scan."}`, href: `/scans/${latest.id}`, cta: "Review the scan" };
    else if (!latestFinished) state = { title: "A scan is in progress", description: "Unused-code findings appear when the scan completes.", href: `/scans/${latest.id}`, cta: "Watch progress" };
    else if (!latestFinished.data.codeAnalysis) state = { title: "Rescan to analyse code", description: "The latest completed scan ran before unused-code analysis was available.", href: "/scans", cta: "Start a scan" };
    else if (latestFinished.data.codeAnalysis.modules === 0) state = { title: "No JavaScript or TypeScript files were analysed", description: "Unused-code analysis supports JavaScript and TypeScript. The latest scan found none on its branch.", href: `/scans/${latestFinished.id}`, cta: "View the scan" };
    else state = { title: "No unused code was found", description: `The latest scan analysed ${latestFinished.data.codeAnalysis.analysed} JavaScript/TypeScript file(s) and found nothing unused.`, href: `/scans/${latestFinished.id}`, cta: "View the scan" };
    return (
      <div className="space-y-6">
        {header}
        <EmptyState
          icon={ScissorsIcon}
          title={state.title}
          description={state.description}
          action={
            <Button asChild>
              <Link href={state.href}>{state.cta}</Link>
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}
      {latest?.data.status === "failed" && (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden />
          <AlertDescription>
            The latest scan of {latest.data.repositoryFullName} failed; the findings below are from earlier scans.{" "}
            <Link href={`/scans/${latest.id}`} className="underline underline-offset-4">
              Review the error
            </Link>
            .
          </AlertDescription>
        </Alert>
      )}
      <section aria-label="Summary" className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="Open, deletion possible" value={open.filter((f) => f.data.actionable).length} hint="strong evidence" />
        <Stat label="Open, review only" value={open.filter((f) => !f.data.actionable).length} hint="evidence too weak to delete automatically" />
        <Stat label="In a pull request" value={all.filter((f) => f.data.status === "accepted").length} hint="accepted, awaiting merge on GitHub" />
        <Stat label="Removed" value={all.filter((f) => f.data.status === "resolved" && f.data.resolution === "merged").length} hint="merged on GitHub" />
      </section>

      <form className="flex flex-wrap items-end gap-3" aria-label="Filter code findings">
        <label className="grid gap-1 text-xs font-medium">
          Repository
          <select name="repository" defaultValue={filter.repository ?? ""} className={selectClass}>
            <option value="">All repositories</option>
            {realRepos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.data.fullName}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">
          Kind
          <select name="kind" defaultValue={filter.kind ?? ""} className={selectClass}>
            <option value="">All kinds</option>
            {CODE_FINDING_KINDS.map((k) => (
              <option key={k} value={k}>
                {CODE_FINDING_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">
          Evidence
          <select name="evidence" defaultValue={filter.evidence ?? ""} className={selectClass}>
            <option value="">Any</option>
            <option value="actionable">Deletion can be proposed</option>
            <option value="review">Review only</option>
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">
          Status
          <select name="status" defaultValue={filter.status} className={selectClass}>
            <option value="open">Open</option>
            <option value="accepted">Accepted</option>
            <option value="rejected">Rejected</option>
            <option value="resolved">Resolved</option>
            <option value="all">All statuses</option>
          </select>
        </label>
        <Button type="submit" variant="outline">
          Apply
        </Button>
      </form>

      <CodeFindingsTable
        rows={rows}
        emptyTitle="No findings match these filters"
        emptyDescription="Change the filters above, or choose “All statuses” to include rejected and resolved findings."
      />
      {findings.truncated && <p className="text-muted-foreground text-xs">Showing the first 2,000 findings by confidence.</p>}
    </div>
  );
}
