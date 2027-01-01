import { CircleAlertIcon, SparklesIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { CodeFindingView } from "@/lib/cleanup/view";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

const RECOMMENDATION_LABELS = { keep: "Keep", investigate: "Investigate", propose_deletion: "Propose deletion" } as const;

const RISK_TONE = {
  low: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  medium: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  high: "bg-red-500/15 text-red-700 dark:text-red-400",
} as const;

export function DeletionRiskBadge({ risk }: { risk: keyof typeof RISK_TONE }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", RISK_TONE[risk])}>
      Deletion risk: {risk}
    </Badge>
  );
}

/**
 * The AI's advisory explanation of a finding, or why there isn't one.
 * `aiStatus` says whether AI is enabled and configured for the organization.
 */
export function AiExplanation({ summary, aiStatus, compact = false }: { summary: CodeFindingView["aiSummary"]; aiStatus: "enabled" | "disabled" | "unavailable"; compact?: boolean }) {
  if (!summary || summary.status === "failed") {
    const reason =
      summary?.status === "failed"
        ? `the AI request failed (${summary.error ?? "unknown error"})`
        : aiStatus === "disabled"
          ? "AI is turned off for this organization (Settings → AI)"
          : aiStatus === "unavailable"
            ? "no AI provider is configured on the server"
            : "it hasn't been generated yet";
    return (
      <p className="text-muted-foreground flex items-start gap-2 text-sm" role="note">
        <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>AI summary unavailable: {reason}. The static-analysis evidence is unchanged.</span>
      </p>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="flex items-start gap-2">
        <SparklesIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>{summary.summary}</span>
      </p>
      {summary.recommendation && (
        <p>
          AI recommendation: <strong>{RECOMMENDATION_LABELS[summary.recommendation]}</strong>
          <span className="text-muted-foreground"> (advisory; it can&apos;t change what may be deleted)</span>
        </p>
      )}
      {!compact && (
        <dl className="grid gap-2">
          {summary.whatItDoes && (
            <div>
              <dt className="font-medium">What it does</dt>
              <dd className="text-muted-foreground">{summary.whatItDoes}</dd>
            </div>
          )}
          {summary.whySuspected && (
            <div>
              <dt className="font-medium">Why it&apos;s suspected to be unused</dt>
              <dd className="text-muted-foreground">{summary.whySuspected}</dd>
            </div>
          )}
          {[
            ["What was checked", summary.checked],
            ["Risks of deleting it", summary.risks],
            ["Check before deleting", summary.additionalChecks],
          ].map(([title, items]) =>
            (items as string[]).length ? (
              <div key={title as string}>
                <dt className="font-medium">{title as string}</dt>
                <dd>
                  <ul className="text-muted-foreground list-disc pl-5">
                    {(items as string[]).map((i) => (
                      <li key={i}>{i}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null,
          )}
        </dl>
      )}
      <p className="text-muted-foreground text-xs">
        {summary.model} · {formatDate(summary.generatedAt)}
      </p>
    </div>
  );
}
