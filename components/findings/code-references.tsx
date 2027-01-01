import { FileCodeIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { SourceReference } from "@/domain/models/finding";
import { formatDetectionMethod } from "@/lib/dashboard/labels";
import { highlightCode } from "@/lib/highlight";

/** Shown highlighted; the rest are listed as locations only. */
const MAX_HIGHLIGHTED = 20;

/** Server component: each reference with its syntax-highlighted line. */
export async function CodeReferences({ references, total }: { references: SourceReference[]; total: number }) {
  if (!references.length) {
    return <p className="text-muted-foreground text-sm">No code references: the flag was not found in the scanned branch.</p>;
  }
  const highlighted = await Promise.all(
    references.slice(0, MAX_HIGHLIGHTED).map((r) => highlightCode(r.snippet || " ", r.language, r.filePath)),
  );
  const rest = references.slice(MAX_HIGHLIGHTED);
  return (
    <div className="space-y-3">
      <ul className="space-y-3">
        {references.slice(0, MAX_HIGHLIGHTED).map((r, i) => (
          <li key={`${r.filePath}:${r.line}`} className="overflow-hidden rounded-lg border">
            <div className="bg-muted/50 flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5 font-mono">
                <FileCodeIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
                <span className="truncate" title={r.filePath}>
                  {r.filePath}
                </span>
                <span className="text-muted-foreground">:{r.line}</span>
              </span>
              <span className="text-muted-foreground">{r.language}</span>
              <span className="text-muted-foreground">{formatDetectionMethod(r.detectionMethod)}</span>
              {r.conditional && <Badge variant="outline">Conditional</Badge>}
              {r.negated && <Badge variant="outline">Negated</Badge>}
            </div>
            <div
              className="overflow-x-auto px-3 py-2 font-mono text-[13px] leading-relaxed [&_pre]:!bg-transparent"
              // Shiki escapes the source code; this HTML contains only its own markup.
              dangerouslySetInnerHTML={{ __html: highlighted[i]! }}
            />
          </li>
        ))}
      </ul>
      {rest.length > 0 && (
        <details className="rounded-lg border px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">{rest.length} more locations</summary>
          <ul className="mt-2 space-y-1 font-mono text-xs">
            {rest.map((r) => (
              <li key={`${r.filePath}:${r.line}`}>
                {r.filePath}:{r.line}
              </li>
            ))}
          </ul>
        </details>
      )}
      {total > references.length && (
        <p className="text-muted-foreground text-xs">
          Showing {references.length} of {total} references (the first {references.length} unique locations are stored per finding).
        </p>
      )}
    </div>
  );
}

/** Server component: one syntax-highlighted snippet (Shiki escapes the code). */
export async function HighlightedSnippet({ code, language, path, className }: { code: string; language: string; path: string; className?: string }) {
  const html = await highlightCode(code || " ", language, path);
  return (
    <div
      className={className ?? "overflow-x-auto rounded-lg border px-3 py-2 font-mono text-[13px] leading-relaxed [&_pre]:!bg-transparent"}
      // Shiki escapes the source code; this HTML contains only its own markup.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
