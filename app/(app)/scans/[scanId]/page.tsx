import { ArrowLeftIcon, DownloadIcon, ScissorsIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AiScanSummaryCard } from "@/components/scans/ai-scan-summary";
import { CoverageCard, languageLabel } from "@/components/scans/coverage-card";
import { LiveScanDetail } from "@/components/scans/scan-detail";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { CODE_FINDING_KINDS } from "@/domain/code-analysis/kinds";
import { CODE_FINDING_KIND_LABELS } from "@/domain/models/code-finding";
import { AccessDenied } from "@/components/shared/access-denied";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toScanAiSummaryView, toScanView } from "@/lib/scans/view";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Scan" };

export default async function ScanDetailPage({ params }: PageProps<"/scans/[scanId]">) {
  const { scanId } = await params;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "scans.read")) return <AccessDenied permission="scans.read" />;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(scanId)) notFound();
  const services = getDomainServices();
  const scan = await services.repos.scans.get(workspace.active.organization.id, scanId);
  if (!scan) notFound();
  const repo = await services.repos.repositories.get(workspace.active.organization.id, scan.data.repositoryId);
  // Scans of the removed demo mode's sample repository are never shown.
  if (repo && isLegacyDemoRepository(repo.data)) notFound();
  const finished = scan.data.status === "completed" || scan.data.status === "partially_completed";
  const code = scan.data.codeAnalysis;
  const report = scan.data.report;
  const exceptions = finished
    ? await services.reports.coverageExceptions(toActor(workspace.user), workspace.active.organization.id, scan.id)
    : { entries: [], total: 0 };
  const languages = code ? Object.entries(code.byLanguage ?? {}).filter(([, n]) => n > 0) : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" asChild className="-ml-2">
          <Link href="/scans">
            <ArrowLeftIcon aria-hidden /> Scans
          </Link>
        </Button>
        {finished && (
          <Button variant="outline" size="sm" asChild>
            {/* Full download: the route checks the session and organization on the server. */}
            <a href={`/api/scans/${scan.id}/report`} download>
              <DownloadIcon aria-hidden /> Download CSV report
            </a>
          </Button>
        )}
      </div>
      <LiveScanDetail initial={toScanView(scan.id, scan.data)} />
      {finished && <AiScanSummaryCard summary={toScanAiSummaryView(scan.data.aiSummary)} />}
      {finished && <CoverageCard coverage={scan.data.coverage} exceptions={exceptions} />}
      {finished && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ScissorsIcon className="size-4" aria-hidden /> Unused code
            </CardTitle>
            <CardDescription>
              {code
                ? code.modules
                  ? `Static analysis of ${code.analysed} of ${code.modules} source file(s) at this commit${languages.length ? ` (${languages.map(([l, n]) => `${n} ${languageLabel(l)}`).join(", ")})` : ""}.`
                  : "No JavaScript, TypeScript, Python, HTML or CSS files were found, so no unused-code analysis ran. Other languages are listed under File coverage as not analysed."
                : "This scan ran before unused-code analysis was available. Rescan to analyse code."}
            </CardDescription>
          </CardHeader>
          {code && code.modules > 0 && (
            <CardContent className="space-y-3 text-sm">
              <p>
                {code.findings === 0 ? (
                  "Nothing unused was found."
                ) : (
                  <>
                    <strong>{code.findings}</strong> finding(s), <strong>{code.actionable}</strong> with strong enough evidence to propose a deletion.{" "}
                    <Link href={`/cleanup?repository=${scan.data.repositoryId}&status=all`} className="underline underline-offset-4">
                      Review them
                    </Link>
                  </>
                )}
              </p>
              {code.findings > 0 && (
                <ul className="text-muted-foreground grid gap-x-6 sm:grid-cols-2">
                  {CODE_FINDING_KINDS.filter((k) => (code.byKind[k] ?? 0) > 0).map((k) => (
                    <li key={k}>
                      {CODE_FINDING_KIND_LABELS[k]}: <span className="text-foreground tabular-nums">{code.byKind[k]}</span>
                    </li>
                  ))}
                </ul>
              )}
              {report && (
                <p className="text-muted-foreground">
                  CSV report generated automatically: {report.rows} row(s), including referenced (retained) items.
                </p>
              )}
              {code.limitations.length > 0 && (
                <div>
                  <p className="font-medium">Why some findings are review-only</p>
                  <ul className="text-muted-foreground list-disc pl-5">
                    {code.limitations.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                </div>
              )}
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
}
