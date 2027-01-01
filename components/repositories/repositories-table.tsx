import { GitBranchIcon, GlobeIcon, LockIcon } from "lucide-react";
import Link from "next/link";
import { LanguageList } from "@/components/repositories/language-bar";
import { RepositoryStatusBadge } from "@/components/repositories/repository-status-badge";
import { ScanStatusBadge } from "@/components/scans/scan-status-badge";
import { StartScanDialog } from "@/components/scans/start-scan-dialog";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ScanStage, ScanStatus } from "@/domain/models";
import { formatRelative } from "@/lib/format";

export interface RepositoryRow {
  id: string;
  name: string;
  owner: string;
  fullName: string;
  visibility: "public" | "private" | "internal";
  defaultBranch: string;
  trackedBranches: string[];
  languages: Record<string, number>;
  status: string;
  lastScanAt: string | null;
  lastScan: { id: string; stage: ScanStage; status: ScanStatus } | null;
}

/** Imported repositories: owner, name, visibility, default branch, connection status, latest scan and "Scan repository". */
export function RepositoriesTable({ rows, now, canScan }: { rows: RepositoryRow[]; now: Date; canScan: boolean }) {
  return (
    <div className="overflow-x-auto rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Repository</TableHead>
            <TableHead className="hidden sm:table-cell">Visibility</TableHead>
            <TableHead className="hidden md:table-cell">Default branch</TableHead>
            <TableHead className="hidden xl:table-cell">Languages</TableHead>
            <TableHead>Connection</TableHead>
            <TableHead className="hidden lg:table-cell">Latest scan</TableHead>
            {canScan && <TableHead className="text-right">Scan</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <Link href={`/repositories/${row.id}`} className="font-medium hover:underline">
                  {row.name}
                </Link>
                <div className="text-muted-foreground text-sm">{row.owner}</div>
              </TableCell>
              <TableCell className="hidden sm:table-cell">
                <Badge variant="outline" className="gap-1 capitalize">
                  {row.visibility === "public" ? <GlobeIcon className="size-3" aria-hidden /> : <LockIcon className="size-3" aria-hidden />}
                  {row.visibility}
                </Badge>
              </TableCell>
              <TableCell className="hidden md:table-cell">
                <span className="inline-flex items-center gap-1 font-mono text-sm">
                  <GitBranchIcon className="size-3.5" aria-hidden />
                  {row.defaultBranch}
                </span>
              </TableCell>
              <TableCell className="hidden xl:table-cell">
                <LanguageList languages={row.languages} />
              </TableCell>
              <TableCell>
                <RepositoryStatusBadge status={row.status} />
              </TableCell>
              <TableCell className="hidden lg:table-cell">
                {row.lastScan ? (
                  <Link href={`/scans/${row.lastScan.id}`} className="inline-flex items-center gap-2 hover:underline" aria-label={`Latest scan of ${row.fullName}`}>
                    <ScanStatusBadge stage={row.lastScan.stage} status={row.lastScan.status} />
                    <span className="text-muted-foreground text-sm">{formatRelative(row.lastScanAt, now)}</span>
                  </Link>
                ) : (
                  <span className="text-muted-foreground text-sm">Never scanned</span>
                )}
              </TableCell>
              {canScan && (
                <TableCell className="text-right">
                  {row.status === "active" ? (
                    <StartScanDialog
                      triggerLabel="Scan repository"
                      triggerSize="sm"
                      repositories={[{ id: row.id, fullName: row.fullName, defaultBranch: row.defaultBranch, trackedBranches: row.trackedBranches }]}
                    />
                  ) : (
                    <span className="text-muted-foreground text-sm">Reconnect to scan</span>
                  )}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
