import { SearchCheckIcon } from "lucide-react";
import Link from "next/link";
import { ClassificationBadge, FindingStatusBadge, RiskBadge, ScoreMeter } from "@/components/findings/badges";
import { EmptyState } from "@/components/shared/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { FindingRow } from "@/lib/dashboard/views";
import { formatRelative } from "@/lib/format";

interface FindingsTableProps {
  rows: FindingRow[];
  now?: Date;
  emptyTitle?: string;
  emptyDescription?: string;
  compact?: boolean;
}

export function FindingsTable({
  rows,
  now = new Date(),
  emptyTitle = "No findings match",
  emptyDescription = "Try clearing some filters, or run a scan to analyse your flags.",
  compact = false,
}: FindingsTableProps) {
  if (!rows.length) return <EmptyState icon={SearchCheckIcon} title={emptyTitle} description={emptyDescription} />;
  return (
    <div className="overflow-hidden rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Flag</TableHead>
            <TableHead>Classification</TableHead>
            <TableHead>Risk</TableHead>
            <TableHead className="text-right">Score</TableHead>
            {!compact && <TableHead className="hidden lg:table-cell">Status</TableHead>}
            {!compact && <TableHead className="hidden text-right md:table-cell">Refs</TableHead>}
            <TableHead className="hidden xl:table-cell">Last usage</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((f) => (
            <TableRow key={f.id}>
              <TableCell className="max-w-72">
                <Link href={`/findings/${f.id}`} className="block truncate font-mono text-sm font-medium hover:underline">
                  {f.key}
                </Link>
                <div className="text-muted-foreground truncate text-xs">
                  {f.repositoryName} · <span className="font-mono">{f.branch}</span>
                </div>
              </TableCell>
              <TableCell>
                <ClassificationBadge classification={f.classification} overridden={f.overridden} />
              </TableCell>
              <TableCell>
                <RiskBadge risk={f.risk} />
              </TableCell>
              <TableCell className="text-right">
                <ScoreMeter score={f.score} />
              </TableCell>
              {!compact && (
                <TableCell className="hidden lg:table-cell">
                  <FindingStatusBadge status={f.status} />
                </TableCell>
              )}
              {!compact && <TableCell className="hidden text-right tabular-nums md:table-cell">{f.referenceCount}</TableCell>}
              <TableCell className="text-muted-foreground hidden xl:table-cell">{f.lastUsageDate ? formatRelative(f.lastUsageDate, now) : "No usage data"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
