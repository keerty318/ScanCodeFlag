import { ArrowLeftIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClassificationBadge, RiskBadge, ScoreMeter } from "@/components/findings/badges";
import { FindingsTable } from "@/components/findings/findings-table";
import { ScanEvidenceCard } from "@/components/flags/scan-evidence-card";
import { AccessDenied } from "@/components/shared/access-denied";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { HEALTH_DESCRIPTIONS, HEALTH_LABELS, formatDetectionMethod } from "@/lib/dashboard/labels";
import { isLegacyDemoFlag } from "@/domain/legacy/demo-records";
import { loadRepositoryIndex } from "@/lib/dashboard/queries";
import { toFindingRow, toFlagRow } from "@/lib/dashboard/views";
import { toFlagScanEvidence } from "@/lib/flags/scan-evidence";
import { formatDate, formatRelative } from "@/lib/format";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Flag" };

const FLAG_TYPE_LABELS: Record<string, string> = {
  release: "Release",
  experiment: "Experiment",
  operational: "Operational",
  permission: "Permission",
  kill_switch: "Kill switch",
  unknown: "Unknown",
};

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

export default async function FlagDetailPage({ params }: PageProps<"/flags/[flagId]">) {
  const { flagId } = await params;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "flags.read")) return <AccessDenied permission="flags.read" />;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(flagId)) notFound();

  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const snapshot = await services.repos.flags.get(orgId, flagId);
  if (!snapshot) notFound();
  const [index, findings, latest] = await Promise.all([
    loadRepositoryIndex(services, orgId),
    services.repos.findings.listFiltered(orgId, { flagId }, "score", { limit: 100 }),
    services.flags.latestScanEvidence(orgId, flagId),
  ]);
  const evidence = latest ? toFlagScanEvidence(latest.scanId, latest.scan, latest.state) : null;
  // Flags of the removed demo mode's sample data are never shown.
  if (isLegacyDemoFlag(snapshot.data.key, snapshot.data.repositoryIds, index.legacyDemoIds)) notFound();
  const names = index.names;
  const flag = toFlagRow(flagId, snapshot.data);
  const now = new Date();
  const findingRows = findings.items.filter((f) => !index.legacyDemoIds.has(f.data.repositoryId)).map((f) => toFindingRow(f.id, f.data, names.get(f.data.repositoryId) ?? f.data.repositoryId));

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/flags">
          <ArrowLeftIcon aria-hidden /> Flags
        </Link>
      </Button>

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ClassificationBadge classification={flag.classification} />
          <RiskBadge risk={flag.risk} />
          <Badge variant="outline">{FLAG_TYPE_LABELS[flag.flagType] ?? flag.flagType}</Badge>
          {flag.lifecycle !== "active" && <Badge variant="secondary">{flag.lifecycle.replace(/_/g, " ")}</Badge>}
        </div>
        <h1 className="font-mono text-2xl font-semibold tracking-tight break-all">{flag.key}</h1>
        {snapshot.data.description && <p className="text-muted-foreground max-w-3xl text-sm">{snapshot.data.description}</p>}
      </header>

      <Card>
        <CardHeader>
          <CardTitle>{HEALTH_LABELS[flag.classification]}</CardTitle>
          <CardDescription>{HEALTH_DESCRIPTIONS[flag.classification]}</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
            <Fact label="Score">
              <ScoreMeter score={flag.score} />
            </Fact>
            <Fact label="Confidence">{Math.round(flag.confidence * 100)}%</Fact>
            <Fact label="References">{flag.referenceCount}</Fact>
            <Fact label="Evaluations">{flag.evaluationCount.toLocaleString("en")}</Fact>
            <Fact label="Last usage">{flag.lastUsageDate ? formatRelative(flag.lastUsageDate, now) : "No usage data"}</Fact>
            <Fact label="Last seen in code">{flag.lastSeenAt ? formatRelative(flag.lastSeenAt, now) : "Never"}</Fact>
            <Fact label="Last analysed">{flag.lastScanAt ? formatRelative(flag.lastScanAt, now) : "Not analysed yet"}</Fact>
            <Fact label="First seen">{formatDate(snapshot.data.firstSeenAt)}</Fact>
            <Fact label="Repositories">{flag.repositoryIds.length ? flag.repositoryIds.map((id) => names.get(id) ?? id).join(", ") : "—"}</Fact>
            <Fact label="Branches">{flag.branches.length ? flag.branches.join(", ") : "—"}</Fact>
            <Fact label="Environments">{flag.environments.length ? flag.environments.join(", ") : "—"}</Fact>
            <Fact label="Languages">{flag.languages.length ? flag.languages.join(", ") : "—"}</Fact>
            <Fact label="Detection">{flag.detectionMethods.length ? flag.detectionMethods.map(formatDetectionMethod).join(", ") : "—"}</Fact>
            <Fact label="Owner">{flag.owner ?? "Unassigned"}</Fact>
            {flag.lastScanAt && snapshot.data.lastScanId && (
              <Fact label="Latest scan">
                <Link href={`/scans/${snapshot.data.lastScanId}`} className="font-mono text-xs underline-offset-4 hover:underline">
                  {snapshot.data.lastScanId}
                </Link>
              </Fact>
            )}
          </dl>
        </CardContent>
      </Card>

      <ScanEvidenceCard flagKey={flag.key} evidence={evidence} />

      <section aria-labelledby="flag-findings" className="space-y-3">
        <h2 id="flag-findings" className="text-lg font-semibold">
          Findings
        </h2>
        <FindingsTable
          rows={findingRows}
          now={now}
          emptyTitle="No findings for this flag"
          emptyDescription="Active and not-yet-classified flags have no findings to triage."
        />
      </section>
    </div>
  );
}
