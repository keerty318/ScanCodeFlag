import { FlagIcon } from "lucide-react";
import Link from "next/link";
import { ClassificationBadge, RiskBadge, ScoreMeter } from "@/components/findings/badges";
import { EmptyState } from "@/components/shared/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { FlagRow } from "@/lib/dashboard/views";
import { formatRelative } from "@/lib/format";

export function FlagsTable({ rows, now = new Date(), repositoryNames }: { rows: FlagRow[]; now?: Date; repositoryNames: Record<string, string> }) {
  if (!rows.length) {
    return <EmptyState icon={FlagIcon} title="No flags match" description="Try clearing some filters, or run a scan to detect flags." />;
  }
  return (
    <div className="overflow-hidden rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Flag</TableHead>
            <TableHead>Classification</TableHead>
            <TableHead>Risk</TableHead>
            <TableHead className="text-right">Score</TableHead>
            <TableHead className="hidden text-right md:table-cell">Refs</TableHead>
            <TableHead className="hidden lg:table-cell">Languages</TableHead>
            <TableHead className="hidden xl:table-cell">Last usage</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((f) => (
            <TableRow key={f.id}>
              <TableCell className="max-w-72">
                <Link href={`/flags/${f.id}`} className="block truncate font-mono text-sm font-medium hover:underline">
                  {f.key}
                </Link>
                <div className="text-muted-foreground truncate text-xs">
                  {f.repositoryIds.length ? f.repositoryIds.map((id) => repositoryNames[id] ?? id).join(", ") : "Not found in code"}
                </div>
              </TableCell>
              <TableCell>
                <ClassificationBadge classification={f.classification} />
              </TableCell>
              <TableCell>
                <RiskBadge risk={f.risk} />
              </TableCell>
              <TableCell className="text-right">
                <ScoreMeter score={f.score} />
              </TableCell>
              <TableCell className="hidden text-right tabular-nums md:table-cell">{f.referenceCount}</TableCell>
              <TableCell className="text-muted-foreground hidden lg:table-cell">{f.languages.join(", ") || "—"}</TableCell>
              <TableCell className="text-muted-foreground hidden xl:table-cell">{f.lastUsageDate ? formatRelative(f.lastUsageDate, now) : "No usage data"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
