import { ClipboardCheckIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { BinaryMatrix, ConfusionMatrixTable, DurationChart } from "@/components/evaluation/charts";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ReviewedFinding } from "@/domain/evaluation/evaluation";
import { formatRatio } from "@/domain/evaluation/metrics";
import { HEALTH_LABELS } from "@/lib/dashboard/labels";
import { formatDate } from "@/lib/format";
import { getNavItem } from "@/lib/navigation";
import { formatDuration } from "@/lib/scans/view";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Evaluation" };

const labelFor = (label: string) => (HEALTH_LABELS as Record<string, string>)[label] ?? label;

const VERDICT_LABELS: Record<ReviewedFinding["verdict"], string> = {
  confirmed: "Confirmed",
  corrected: "Reclassified",
  rejected: "Cleanup rejected",
};

const OUTCOME_TONE = {
  TP: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  TN: "bg-muted text-muted-foreground",
  FP: "bg-red-500/15 text-red-700 dark:text-red-400",
  FN: "bg-red-500/15 text-red-700 dark:text-red-400",
} as const;

const OUTCOME_TITLES = { TP: "correctly flagged as stale", TN: "correctly not flagged", FP: "flagged as stale, but it isn't", FN: "missed: stale, but not flagged" } as const;

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="gap-1">
      <CardHeader className="gap-1">
        <CardDescription className="font-medium">{label}</CardDescription>
        <CardTitle className="text-3xl font-semibold tabular-nums">{value}</CardTitle>
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
      </CardHeader>
    </Card>
  );
}

export default async function EvaluationPage() {
  const item = getNavItem("/evaluation");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "evaluation.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="evaluation.read" />
      </div>
    );
  }
  const report = await getDomainServices().evaluation.evaluate(workspace.active.organization.id);
  const header = (
    <PageHeader
      title={item.title}
      description="How well the analysis matches your team's decisions on real findings, and how long scans take."
    />
  );

  if (report.totalFindings === 0 && report.scans.length === 0) {
    return (
      <div className="space-y-6">
        {header}
        <EmptyState
          icon={ClipboardCheckIcon}
          title="Nothing to evaluate yet"
          description="Scan a repository, then review its findings (mark reviewed, change the classification, approve or reject cleanup). Accuracy is measured against those decisions."
          action={
            <Button asChild>
              <Link href="/scans">Go to scans</Link>
            </Button>
          }
        />
      </div>
    );
  }

  const s = report.stale;
  const chronological = [...report.scans].reverse();

  return (
    <div className="space-y-6">
      {header}
      {report.truncated && (
        <Alert>
          <AlertDescription>Large organization: only the first 2,000 findings by score are evaluated.</AlertDescription>
        </Alert>
      )}

      <section aria-label="Review-based metrics" className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Reviewed findings" value={String(report.reviewed.length)} hint={`of ${report.totalFindings} findings`} />
        <Stat label="Correctly flagged stale" value={String(s.tp)} hint="confirmed by reviewers" />
        <Stat label="False positives" value={String(s.fp)} hint="flagged stale, reviewer disagreed" />
        <Stat label="Known misses" value={String(s.knownMisses)} hint="reviewer reclassified as stale" />
        <Stat label="Precision" value={formatRatio(s.precision)} hint="TP / (TP + FP), reviewed only" />
        <Stat
          label="Avg. scan duration"
          value={report.duration.meanMs === null ? "—" : formatDuration(Math.round(report.duration.meanMs))}
          hint={report.duration.count ? `mean of ${report.duration.count} completed scan${report.duration.count === 1 ? "" : "s"}` : "no completed scans"}
        />
      </section>

      <Alert>
        <AlertDescription>
          <strong>Recall and F1 aren&apos;t measurable</strong> on real repositories: there is no answer key, so stale flags nobody reviewed, or that a scan
          never reported, are unknown. Known misses are a lower bound, not recall.
        </AlertDescription>
      </Alert>

      {report.reviewed.length === 0 ? (
        <EmptyState
          icon={ClipboardCheckIcon}
          title="No reviewed findings yet"
          description={`${report.unreviewed} finding${report.unreviewed === 1 ? " is" : "s are"} waiting for review. Accuracy appears once someone marks findings reviewed, changes a classification, or approves or rejects a cleanup.`}
          action={
            <Button asChild variant="outline">
              <Link href="/findings">Review findings</Link>
            </Button>
          }
        />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Stale detection on reviewed findings</CardTitle>
                <CardDescription>
                  {report.confirmed} confirmed · {report.corrected} reclassified · {report.rejected} cleanup rejected · {report.unreviewed} not reviewed (excluded)
                </CardDescription>
              </CardHeader>
              <CardContent>
                <BinaryMatrix tp={s.tp} fp={s.fp} fn={s.knownMisses} tn={s.tn} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Classification agreement</CardTitle>
                <CardDescription>
                  {report.classification.total
                    ? `${report.classification.correct} of ${report.classification.total} reviewed findings kept the analysis's class · accuracy ${formatRatio(report.classification.accuracy)}`
                    : "No reviewed finding has a known class yet (rejections only say “not stale”)."}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {report.classification.total > 0 && (
                  <ConfusionMatrixTable
                    actualLabels={report.classification.actualLabels}
                    predictedLabels={report.classification.predictedLabels}
                    matrix={report.classification.matrix}
                    labelFor={labelFor}
                    actualTitle="Reviewer's class"
                  />
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Reviewed findings</CardTitle>
              <CardDescription>Most recent decisions first (up to 50).</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Flag</TableHead>
                    <TableHead>Analysis</TableHead>
                    <TableHead>Reviewer</TableHead>
                    <TableHead>Decision</TableHead>
                    <TableHead>Outcome</TableHead>
                    <TableHead className="hidden md:table-cell">Decided</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.reviewed.slice(0, 50).map((r) => (
                    <TableRow key={r.findingId}>
                      <TableCell>
                        <Link href={`/findings/${r.findingId}`} className="font-mono text-sm hover:underline">
                          {r.flagKey}
                        </Link>
                      </TableCell>
                      <TableCell>{labelFor(r.predicted)}</TableCell>
                      <TableCell>{r.actual ? labelFor(r.actual) : "Not stale"}</TableCell>
                      <TableCell>{VERDICT_LABELS[r.verdict]}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={cn("border-transparent", OUTCOME_TONE[r.outcome])} title={OUTCOME_TITLES[r.outcome]}>
                          {r.outcome}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden md:table-cell">{r.reviewedAt ? formatDate(r.reviewedAt) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Scan duration</CardTitle>
          <CardDescription>
            {report.duration.count
              ? `Last ${report.scans.length} completed scans · mean ${formatDuration(Math.round(report.duration.meanMs!))} · median ${formatDuration(Math.round(report.duration.medianMs!))}`
              : "No completed scans yet"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {report.scans.length > 0 && <DurationChart scans={chronological.map((h, i) => ({ label: `#${i + 1}`, durationMs: h.durationMs }))} />}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>How these numbers are calculated</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <ul className="list-disc space-y-1 pl-5">
            <li>Only your team&apos;s decisions on real findings are used as labels; nothing is estimated, sampled or taken from sample data.</li>
            <li>
              <strong>Reclassified:</strong> a reviewer changed the classification, so their class is the true one. <strong>Confirmed:</strong> marked reviewed,
              approved or resolved without changing it. <strong>Cleanup rejected:</strong> the flag isn&apos;t stale (exact class unknown).
            </li>
            <li>Open, snoozed and ignored findings have no decision and are excluded.</li>
            <li>
              A finding counts as <strong>stale</strong> when its class is Possibly Stale, Abandoned or Unused. Precision = TP / (TP + FP); “—” means there is
              nothing to divide by yet.
            </li>
            <li>Scan duration is the measured duration of completed scans; scans without one are excluded.</li>
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
