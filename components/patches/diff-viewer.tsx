import { FileCodeIcon } from "lucide-react";
import { parseUnifiedDiff } from "@/domain/patches/diff";
import { cn } from "@/lib/utils";

const ROW: Record<string, string> = {
  add: "bg-emerald-500/10 text-emerald-900 dark:text-emerald-200",
  remove: "bg-red-500/10 text-red-900 dark:text-red-200",
  context: "",
  meta: "text-muted-foreground italic",
};
const SIGN: Record<string, string> = { add: "+", remove: "-", context: " ", meta: "" };
const SR: Record<string, string> = { add: "Added: ", remove: "Removed: ", context: "", meta: "" };

/** Unified diff, one collapsible table per file, with old/new line numbers. */
export function DiffViewer({ diff, truncated = false }: { diff: string; truncated?: boolean }) {
  const files = parseUnifiedDiff(diff);
  if (!files.length) return <p className="text-muted-foreground text-sm">No changes.</p>;
  return (
    <div className="space-y-3">
      {files.map((file) => (
        <details key={file.path} open className="overflow-hidden rounded-lg border">
          <summary className="bg-muted/50 flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
            <FileCodeIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
              {file.path}
            </span>
            <span className="text-emerald-700 tabular-nums dark:text-emerald-400">+{file.additions}</span>
            <span className="text-red-700 tabular-nums dark:text-red-400">−{file.deletions}</span>
          </summary>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse font-mono text-[12px] leading-5">
              <caption className="sr-only">Changes to {file.path}</caption>
              <tbody>
                {file.hunks.map((hunk, h) => (
                  <HunkRows key={h} header={hunk.header} lines={hunk.lines} />
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
      {truncated && <p className="text-muted-foreground text-xs">The diff is too large to show in full. The stored patch is complete.</p>}
    </div>
  );
}

function HunkRows({ header, lines }: { header: string; lines: ReturnType<typeof parseUnifiedDiff>[number]["hunks"][number]["lines"] }) {
  return (
    <>
      <tr className="bg-blue-500/5 text-muted-foreground">
        <td colSpan={4} className="px-3 py-0.5">
          {header}
        </td>
      </tr>
      {lines.map((line, i) => (
        <tr key={i} className={cn(ROW[line.kind])}>
          <td className="text-muted-foreground w-10 border-r px-2 text-right select-none tabular-nums">{line.oldNumber ?? ""}</td>
          <td className="text-muted-foreground w-10 border-r px-2 text-right select-none tabular-nums">{line.newNumber ?? ""}</td>
          <td className="w-4 px-1 select-none" aria-hidden>
            {SIGN[line.kind]}
          </td>
          <td className="pr-3 whitespace-pre">
            <span className="sr-only">{SR[line.kind]}</span>
            {line.text}
          </td>
        </tr>
      ))}
    </>
  );
}
