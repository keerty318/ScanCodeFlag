import { BotIcon, CodeIcon, FlagIcon, GavelIcon, LineChartIcon, UserCheckIcon } from "lucide-react";
import type { TimelineEvent, TimelineKind } from "@/domain/dashboard/finding-insights";
import type { EvidenceItem } from "@/domain/models/finding";
import type { HealthClassification } from "@/domain/dashboard/filters";
import { HEALTH_LABELS, humanizeCode } from "@/lib/dashboard/labels";
import type { AiAnalysisView } from "@/lib/dashboard/views";
import { cn } from "@/lib/utils";

const KIND_ICON: Record<TimelineKind, typeof CodeIcon> = {
  code: CodeIcon,
  usage: LineChartIcon,
  finding: FlagIcon,
  triage: UserCheckIcon,
  decision: GavelIcon,
};

export function EvidenceTimeline({ events }: { events: TimelineEvent[] }) {
  if (!events.length) return <p className="text-muted-foreground text-sm">No dated evidence yet.</p>;
  return (
    <ol className="relative space-y-4 border-l pl-6" aria-label="Evidence timeline">
      {events.map((e, i) => {
        const Icon = KIND_ICON[e.kind];
        return (
          <li key={`${e.at}-${i}`} className="relative">
            <span className="bg-background absolute top-0.5 -left-[2.07rem] grid size-6 place-items-center rounded-full border" aria-hidden>
              <Icon className="text-muted-foreground size-3.5" />
            </span>
            <p className="text-sm font-medium">{e.title}</p>
            <p className="text-muted-foreground text-xs">
              <time dateTime={e.at}>{new Date(e.at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })}</time>
            </p>
            {e.detail && <p className="mt-1 text-sm">{e.detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}

const EVIDENCE_KIND_LABELS: Record<EvidenceItem["kind"], string> = {
  code: "Code",
  usage: "Usage",
  repository: "Repository",
  config: "Configuration",
  process: "Process",
};

/** Undated evidence the deterministic engine cited, grouped by kind. */
export function EvidenceList({ items }: { items: EvidenceItem[] }) {
  if (!items.length) return <p className="text-muted-foreground text-sm">No evidence items recorded.</p>;
  const groups = Object.entries(Object.groupBy(items, (i) => i.kind)) as [EvidenceItem["kind"], EvidenceItem[]][];
  return (
    <dl className="space-y-4">
      {groups.map(([kind, list]) => (
        <div key={kind}>
          <dt className="text-muted-foreground mb-1 text-xs font-medium tracking-wide uppercase">{EVIDENCE_KIND_LABELS[kind]}</dt>
          <dd>
            <ul className="divide-y rounded-lg border">
              {list.map((item, i) => (
                <li key={i} className="flex items-start justify-between gap-4 px-3 py-2 text-sm">
                  <span>{item.label}</span>
                  {item.value !== null && <span className="text-muted-foreground shrink-0 font-mono text-xs">{String(item.value)}</span>}
                </li>
              ))}
            </ul>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ScoreBreakdown({ components }: { components: { name: string; score: number; weight: number; contribution: number; available: boolean }[] }) {
  if (!components.length) return null;
  const NAMES: Record<string, string> = {
    age: "Age",
    inactivity: "Inactivity",
    permanentState: "Permanent state",
    lowUsage: "Low usage",
    codeComplexity: "Code complexity",
    repositoryActivity: "Repository activity",
  };
  return (
    <table className="w-full text-sm">
      <caption className="sr-only">Score components</caption>
      <thead className="text-muted-foreground text-xs">
        <tr>
          <th scope="col" className="pb-2 text-left font-medium">
            Signal
          </th>
          <th scope="col" className="pb-2 text-right font-medium">
            Value
          </th>
          <th scope="col" className="pb-2 text-right font-medium">
            Weight
          </th>
          <th scope="col" className="pb-2 text-right font-medium">
            Points
          </th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {components.map((c) => (
          <tr key={c.name} className={cn(!c.available && "text-muted-foreground")}>
            <td className="py-1.5">
              {NAMES[c.name] ?? humanizeCode(c.name)}
              {!c.available && <span className="ml-1 text-xs">(no data, neutral)</span>}
            </td>
            <td className="py-1.5 text-right tabular-nums">{Math.round(c.score)}</td>
            <td className="py-1.5 text-right tabular-nums">{Math.round(c.weight * 100)}%</td>
            <td className="py-1.5 text-right font-medium tabular-nums">{c.contribution.toFixed(1)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const AI_ERROR_LABELS: Record<string, string> = {
  missing_api_key: "no AI provider API key is configured",
  timeout: "the AI provider timed out",
  rate_limited: "the AI provider rate limit was reached",
  provider_error: "the AI provider returned an error",
  invalid_response: "the AI reply was not valid",
  safety_refusal: "the AI provider declined the request",
  token_limit: "the request was too large for the model",
};

/** Advisory AI analysis (or the reason it is missing). Never authoritative. */
export function AiExplanation({
  summary,
  analysis = null,
  deterministic,
}: {
  summary: string | null;
  analysis?: AiAnalysisView | null;
  deterministic?: HealthClassification;
}) {
  if (analysis?.status === "failed") {
    return (
      <div className="flex gap-3">
        <BotIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
        <p className="text-muted-foreground text-sm">
          AI enrichment was unavailable ({AI_ERROR_LABELS[analysis.error?.kind ?? ""] ?? "unknown error"}). The deterministic analysis above is used instead.
        </p>
      </div>
    );
  }
  const text = analysis?.reasoning ?? summary;
  if (!text) {
    return (
      <div className="flex gap-3">
        <BotIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
        <p className="text-muted-foreground text-sm">AI explanations are not available for this finding yet. The deterministic analysis above is the source of truth.</p>
      </div>
    );
  }
  return (
    <div className="flex gap-3">
      <BotIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 space-y-3 text-sm">
        {analysis?.classification && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">AI opinion:</span>
            <span className="font-medium">{HEALTH_LABELS[analysis.classification]}</span>
            {analysis.confidence !== null && <span className="text-muted-foreground">{Math.round(analysis.confidence * 100)}% confident</span>}
            {analysis.agreesWithDeterministic === true && <span className="text-emerald-700 dark:text-emerald-400">agrees with the analysis</span>}
            {analysis.agreesWithDeterministic === false && deterministic && (
              <span className="text-amber-700 dark:text-amber-400">differs from the analysis ({HEALTH_LABELS[deterministic]}), which stands</span>
            )}
          </div>
        )}
        <p className="whitespace-pre-line">{text}</p>
        {analysis && analysis.potentialRisks.length > 0 && (
          <div>
            <p className="text-muted-foreground text-xs font-medium">Potential risks</p>
            <ul className="list-disc space-y-0.5 pl-5">
              {analysis.potentialRisks.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        )}
        {analysis && analysis.advisories.length > 0 && (
          <ul className="space-y-0.5 text-xs text-amber-700 dark:text-amber-400" aria-label="AI advisories">
            {analysis.advisories.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        )}
        <p className="text-muted-foreground text-xs">
          AI-generated and advisory only. It never changes the classification, score, safety checks or approvals.
          {analysis && (
            <>
              {" "}
              {analysis.model} via {analysis.provider} · <time dateTime={analysis.analyzedAt}>{new Date(analysis.analyzedAt).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })}</time>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
