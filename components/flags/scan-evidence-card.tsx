import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { RECOMMENDATION_DESCRIPTIONS } from "@/domain/analysis/recommendation";
import { formatDetectionMethod } from "@/lib/dashboard/labels";
import { describeUse, PROVIDER_LABELS, type FlagScanEvidence } from "@/lib/flags/scan-evidence";
import { formatDate } from "@/lib/format";

/**
 * Evidence from the flag's latest scan: provider, declarations, references,
 * related flags and the commit they were read from. Missing facts are shown
 * as unknown, never inferred.
 */
export function ScanEvidenceCard({
  flagKey,
  evidence,
}: {
  flagKey: string;
  evidence: FlagScanEvidence | null;
}) {
  if (!evidence) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Scan evidence</CardTitle>
          <CardDescription>
            This flag hasn&apos;t been seen by a repository scan yet, so its declarations and
            references are unknown.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const e = evidence;
  const declaredSdks = e.sdkDependencies.filter((d) =>
    e.providers.some((p) => p.id === d.provider),
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Scan evidence
          {e.recommendation && (
            <Badge variant={e.recommendation === "CLEANUP" ? "default" : e.recommendation === "KEEP" ? "secondary" : "outline"} title={RECOMMENDATION_DESCRIPTIONS[e.recommendation]}>
              {e.recommendation}
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          From the{" "}
          <Link href={`/scans/${e.scanId}`} className="underline-offset-4 hover:underline">
            latest scan
          </Link>{" "}
          of <span className="font-mono">{e.repositoryFullName}</span> on{" "}
          <span className="font-mono">{e.branch}</span> at commit{" "}
          {e.commitSha ? (
            <span className="font-mono" title={e.commitSha}>
              {e.commitSha.slice(0, 7)}
            </span>
          ) : (
            "unknown"
          )}
          {e.scannedAt && <> · {formatDate(e.scannedAt)}</>}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <section aria-labelledby="ev-provider" className="space-y-1.5">
          <h3 id="ev-provider" className="text-sm font-semibold">
            Provider
          </h3>
          {e.providers.length ? (
            <div className="flex flex-wrap gap-1.5">
              {e.providers.map((p) => (
                <Badge key={p.id} variant="secondary">
                  {p.label}{" "}
                  <span className="text-muted-foreground ml-1 font-normal">
                    ({p.via === "code" ? "SDK call" : "declaration"})
                  </span>
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              Unknown: only generic patterns refer to this flag.
            </p>
          )}
          {declaredSdks.length > 0 && (
            <p className="text-muted-foreground text-xs">
              SDK in dependencies:{" "}
              {declaredSdks
                .map((d) => `${d.packageName}${d.version ? ` ${d.version}` : ""} (${d.manifest})`)
                .join(", ")}
            </p>
          )}
        </section>

        <section aria-labelledby="ev-declarations" className="space-y-1.5">
          <h3 id="ev-declarations" className="text-sm font-semibold">
            Declarations
          </h3>
          {e.declarations.length ? (
            <ul className="space-y-1 text-sm">
              {e.declarations.map((d) => (
                <li
                  key={`${d.sourceFile}:${d.lineNumber}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  <span className="font-mono">
                    {d.sourceFile}:{d.lineNumber}
                  </span>
                  <Badge variant="outline">{d.format}</Badge>
                  <span className="text-muted-foreground">
                    {PROVIDER_LABELS[d.provider] ?? "configuration"} · default{" "}
                    {d.defaultValue === null ? "unknown" : String(d.defaultValue)}
                    {d.inTest && " · test fixture"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-sm">
              None found in the repository. It may be defined in the provider&apos;s dashboard.
            </p>
          )}
        </section>

        <section aria-labelledby="ev-references" className="space-y-1.5">
          <h3 id="ev-references" className="text-sm font-semibold">
            References ({e.references.length}
            {e.testReferenceCount ? `, ${e.testReferenceCount} in tests` : ""})
          </h3>
          {e.references.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Location</TableHead>
                  <TableHead>Use</TableHead>
                  <TableHead className="hidden md:table-cell">Code</TableHead>
                  <TableHead className="hidden sm:table-cell">Detection</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {e.references.map((r) => (
                  <TableRow key={`${r.sourceFile}:${r.lineNumber}:${r.column}`}>
                    <TableCell className="font-mono text-xs">
                      {r.sourceFile}:{r.lineNumber}
                      {r.inTest && (
                        <Badge variant="outline" className="ml-2">
                          test
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">{describeUse(r)}</TableCell>
                    <TableCell
                      className="hidden max-w-md truncate font-mono text-xs md:table-cell"
                      title={r.codeSnippet}
                    >
                      {r.codeSnippet}
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden text-xs sm:table-cell">
                      {formatDetectionMethod(r.detectionMethod)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p className="text-muted-foreground text-sm">
              No code references in this scan
              {e.declarations.length ? " — declared in configuration only." : "."}
            </p>
          )}
        </section>

        <section aria-labelledby="ev-related" className="space-y-1.5">
          <h3 id="ev-related" className="text-sm font-semibold">
            Related flags
          </h3>
          {e.related.length ? (
            <ul className="space-y-1 text-sm">
              {e.related.map((r) => (
                <li key={`${r.relatedKey}:${r.sourceFile}:${r.lineNumber}`}>
                  <span className="font-mono">{r.relatedKey}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · same condition as <span className="font-mono">{flagKey}</span> at{" "}
                    {r.sourceFile}:{r.lineNumber}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-sm">
              None found. Only flags read in the same condition are detected; nested guards
              aren&apos;t.
            </p>
          )}
        </section>
      </CardContent>
    </Card>
  );
}
