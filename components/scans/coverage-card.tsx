import { FileSearchIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ANALYSIS_DEPTHS, ANALYSIS_DEPTH_LABELS, COVERAGE_REASON_LABELS, coverageBuckets, type StoredCoverageEntry } from "@/domain/scans/coverage";
import type { Scan } from "@/domain/models";

type Coverage = NonNullable<Scan["coverage"]>;

const LANGUAGE_LABELS: Record<string, string> = {
  typescript: "TypeScript",
  javascript: "JavaScript",
  python: "Python",
  html: "HTML",
  json: "JSON",
  css: "CSS",
  yaml: "YAML",
  properties: "Properties",
  go: "Go",
  java: "Java",
};

export const languageLabel = (language: string) => LANGUAGE_LABELS[language] ?? language;

function reasonLabel(key: string) {
  const [status, reason] = key.split(":") as [string, keyof typeof COVERAGE_REASON_LABELS];
  return `${status === "failed" ? "Failed" : "Skipped"}: ${COVERAGE_REASON_LABELS[reason] ?? reason}`;
}

/** What a scan did with every file it found: analysed, skipped (with why) or failed. */
export function CoverageCard({
  coverage,
  exceptions,
}: {
  coverage: Coverage | null;
  exceptions: { entries: StoredCoverageEntry[]; total: number };
}) {
  if (!coverage) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileSearchIcon className="size-4" aria-hidden /> File coverage
          </CardTitle>
          <CardDescription>
            This scan ran before per-file coverage was recorded. Rescan to see it.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const buckets = coverageBuckets(coverage);
  // Older scans didn't record depth: analysed files can't be split into full and partial.
  const stats: [string, number | string][] = [
    ["Discovered", buckets.discovered],
    ...(buckets.fullyAnalyzed === null
      ? ([["Analyzed", coverage.analyzed]] as [string, number][])
      : ([
          ["Fully analyzed", buckets.fullyAnalyzed],
          ["Partially analyzed", buckets.partiallyAnalyzed ?? 0],
        ] as [string, number][])),
    ["Unsupported", buckets.unsupported],
    ["Skipped", buckets.skipped],
    ["Failed", buckets.failed],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <FileSearchIcon className="size-4" aria-hidden /> File coverage
          {coverage.complete ? (
            <Badge variant="secondary">Complete</Badge>
          ) : (
            <Badge variant="destructive">Partial</Badge>
          )}
        </CardTitle>
        <CardDescription>
          {coverage.listingTruncated
            ? "GitHub didn't return the complete file list, so some files were never seen. Results don't cover the whole repository."
            : coverage.failed > 0
              ? "Some eligible files couldn't be analysed. Results don't cover them."
              : "Every eligible file at this commit was analysed. Skipped files are listed with the reason."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {stats.map(([label, value]) => (
            <div key={label} className="rounded-md border p-3">
              <dt className="text-muted-foreground text-xs">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        {Object.keys(coverage.byLanguage).length > 0 && (
          <div>
            <p className="font-medium">Read and analysed, by language</p>
            <ul className="text-muted-foreground flex flex-wrap gap-x-4">
              {Object.entries(coverage.byLanguage)
                .sort((a, b) => b[1] - a[1])
                .map(([lang, n]) => (
                  <li key={lang}>
                    {languageLabel(lang)}: <span className="text-foreground tabular-nums">{n}</span>
                  </li>
                ))}
            </ul>
          </div>
        )}
        {coverage.byDepth && Object.keys(coverage.byDepth).length > 0 ? (
          <div>
            <p className="font-medium">How deeply</p>
            <ul className="text-muted-foreground grid gap-x-6 sm:grid-cols-2">
              {ANALYSIS_DEPTHS.filter((d) => (coverage.byDepth?.[d] ?? 0) > 0).map((d) => (
                <li key={d}>
                  {ANALYSIS_DEPTH_LABELS[d]}: <span className="text-foreground tabular-nums">{coverage.byDepth![d]}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-muted-foreground">This scan didn&apos;t record how deeply each file was analysed. Rescan to see it.</p>
        )}
        {Object.keys(coverage.byReason).length > 0 && (
          <div>
            <p className="font-medium">Not analysed</p>
            <ul className="text-muted-foreground grid gap-x-6 sm:grid-cols-2">
              {Object.entries(coverage.byReason)
                .sort((a, b) => b[1] - a[1])
                .map(([key, n]) => (
                  <li key={key}>
                    {reasonLabel(key)}: <span className="text-foreground tabular-nums">{n}</span>
                  </li>
                ))}
            </ul>
          </div>
        )}
        {exceptions.entries.length > 0 && (
          <details>
            <summary className="cursor-pointer font-medium">
              Skipped and failed files ({exceptions.total}
              {exceptions.total > exceptions.entries.length
                ? `, first ${exceptions.entries.length} shown`
                : ""}
              )
            </summary>
            <ul className="mt-2 max-h-80 space-y-1 overflow-y-auto">
              {exceptions.entries.map((e) => (
                <li key={e.path} className="flex flex-wrap items-baseline gap-x-2">
                  <code className="break-all text-xs">{e.path}</code>
                  <span
                    className={
                      e.status === "failed"
                        ? "text-destructive text-xs"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {e.status === "failed" ? "Failed" : "Skipped"}:{" "}
                    {e.reason
                      ? (COVERAGE_REASON_LABELS[e.reason as keyof typeof COVERAGE_REASON_LABELS] ??
                        e.reason)
                      : "unknown"}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
