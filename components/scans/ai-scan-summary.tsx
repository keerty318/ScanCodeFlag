import { CircleAlertIcon, SparklesIcon } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ScanAiSummaryView } from "@/lib/scans/view";
import { formatDate } from "@/lib/format";

const UNAVAILABLE_TITLE = {
  failed: "AI summary unavailable: the request failed",
  disabled: "AI summary unavailable: AI is turned off",
  unavailable: "AI summary unavailable: no AI provider is configured",
  skipped: "No AI summary for this scan",
} as const;

const refHref = (ref: ScanAiSummaryView["keyPoints"][number]["refs"][number]) =>
  ref.kind === "code_finding" ? `/cleanup/${encodeURIComponent(ref.id)}` : `/flags/${encodeURIComponent(ref.id)}`;

/**
 * The repository-level AI summary of a finished scan, or exactly why there
 * isn't one. Advisory: findings, evidence and the CSV report come from the
 * deterministic analysis and are shown whatever happens here.
 */
export function AiScanSummaryCard({ summary }: { summary: ScanAiSummaryView | null }) {
  return (
    <Card aria-labelledby="ai-scan-summary-title">
      <CardHeader>
        <CardTitle id="ai-scan-summary-title" className="flex items-center gap-2">
          <SparklesIcon className="size-4" aria-hidden /> AI summary
          <Badge variant="outline">Advisory</Badge>
        </CardTitle>
        <CardDescription>
          Written by AI from this scan&apos;s stored findings and evidence. It can&apos;t change findings or approve deletions.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!summary ? (
          <Unavailable title="No AI summary was recorded for this scan" reason="The scan ran before repository summaries existed, or the AI stage stopped early (see the scan warnings)." />
        ) : summary.status !== "succeeded" ? (
          <Unavailable title={UNAVAILABLE_TITLE[summary.status]} reason={summary.reason} />
        ) : (
          <Succeeded summary={summary} />
        )}
      </CardContent>
    </Card>
  );
}

function Unavailable({ title, reason }: { title: string; reason: string | null }) {
  return (
    <div className="text-muted-foreground flex items-start gap-2" role="note">
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div>
        <p className="text-foreground font-medium">{title}</p>
        {reason && <p>{reason}</p>}
        <p>Findings, evidence and the CSV report are unaffected.</p>
      </div>
    </div>
  );
}

function Succeeded({ summary }: { summary: ScanAiSummaryView }) {
  const basis = summary.basis;
  const partial = basis && (basis.sentCodeFindings < basis.codeFindings || basis.sentFlagFindings < basis.flagFindings);
  return (
    <>
      {summary.overview && <p>{summary.overview}</p>}
      {summary.keyPoints.length > 0 && (
        <section aria-label="Key points">
          <h3 className="font-medium">Key points</h3>
          <ul className="list-disc space-y-1 pl-5">
            {summary.keyPoints.map((p, i) => (
              <li key={i}>
                {p.text}
                {p.refs.length > 0 && (
                  <span className="text-muted-foreground">
                    {" "}
                    (
                    {p.refs.map((r, j) => (
                      <span key={`${r.kind}-${r.id}`}>
                        {j > 0 && ", "}
                        <Link href={refHref(r)} className="underline underline-offset-4">
                          {r.label}
                        </Link>
                      </span>
                    ))}
                    )
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <dl className="grid gap-3">
        {(
          [
            ["Risks", summary.riskSummary],
            ["Cleanup", summary.cleanupSummary],
            ["What the analysis couldn't establish", summary.uncertainty],
          ] as const
        ).map(([title, text]) =>
          text ? (
            <div key={title}>
              <dt className="font-medium">{title}</dt>
              <dd className="text-muted-foreground">{text}</dd>
            </div>
          ) : null,
        )}
        {summary.nextSteps.length > 0 && (
          <div>
            <dt className="font-medium">Suggested review steps</dt>
            <dd>
              <ul className="text-muted-foreground list-disc pl-5">
                {summary.nextSteps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
      </dl>
      <p className="text-muted-foreground text-xs">
        {basis &&
          `Based on ${basis.sentCodeFindings} of ${basis.codeFindings} unused-code finding(s) and ${basis.sentFlagFindings} of ${basis.flagFindings} flag finding(s)${partial ? " (the rest were left out to stay within the request size limit)" : ""}. `}
        {summary.droppedReferences > 0 && `${summary.droppedReferences} citation(s) to findings that don't exist were removed. `}
        {summary.model} via {summary.provider}, {formatDate(summary.generatedAt)}.
      </p>
    </>
  );
}
