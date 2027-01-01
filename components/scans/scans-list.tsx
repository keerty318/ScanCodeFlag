"use client";

import { ScanSearchIcon, WifiOffIcon } from "lucide-react";
import Link from "next/link";
import { ProgressBar } from "@/components/scans/scan-progress";
import { ScanStatusBadge } from "@/components/scans/scan-status-badge";
import { EmptyState } from "@/components/shared/empty-state";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useLiveScans } from "@/hooks/use-live-scans";
import { useWorkspace } from "@/hooks/use-workspace";
import { formatRelative } from "@/lib/format";
import { formatDuration, type ScanView } from "@/lib/scans/view";

export function ScansTable({ scans, now = new Date() }: { scans: ScanView[]; now?: Date }) {
  if (!scans.length) {
    return <EmptyState icon={ScanSearchIcon} title="No scans yet" description="Start a scan to detect feature flags in a connected repository." />;
  }
  return (
    <div className="rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Repository</TableHead>
            <TableHead>Stage</TableHead>
            <TableHead className="hidden w-40 md:table-cell">Progress</TableHead>
            <TableHead className="hidden text-right lg:table-cell">Files</TableHead>
            <TableHead className="text-right">Flags</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Findings</TableHead>
            <TableHead className="hidden lg:table-cell">Started</TableHead>
            <TableHead className="hidden xl:table-cell">Duration</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {scans.map((scan) => (
            <TableRow key={scan.id}>
              <TableCell>
                <Link href={`/scans/${scan.id}`} className="font-medium hover:underline">
                  {scan.repositoryFullName}
                </Link>
                <div className="text-muted-foreground font-mono text-xs">{scan.branch}</div>
              </TableCell>
              <TableCell>
                <ScanStatusBadge stage={scan.currentStage} status={scan.status} />
              </TableCell>
              <TableCell className="hidden md:table-cell">
                <ProgressBar value={scan.progress} label={`Progress for ${scan.repositoryFullName}`} />
              </TableCell>
              <TableCell className="hidden text-right tabular-nums lg:table-cell">
                {scan.filesScanned}
                {scan.totalFiles !== null ? ` / ${scan.totalFiles}` : ""}
              </TableCell>
              <TableCell className="text-right tabular-nums">{scan.flagsDetected}</TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">{scan.findingsGenerated}</TableCell>
              <TableCell className="text-muted-foreground hidden lg:table-cell">{formatRelative(scan.startedAt ?? scan.createdAt, now)}</TableCell>
              <TableCell className="text-muted-foreground hidden xl:table-cell">{formatDuration(scan.durationMs)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** Live list: server-rendered initial rows, then Firestore listener updates. */
export function LiveScansList({
  initial,
  hiddenRepositoryIds = [],
}: {
  initial: ScanView[];
  /** Repositories whose scans are never listed (legacy demo data), applied to live updates too. */
  hiddenRepositoryIds?: string[];
}) {
  const { organization } = useWorkspace();
  const { scans: live, error } = useLiveScans(organization.id, initial);
  const scans = live.filter((s) => !hiddenRepositoryIds.includes(s.repositoryId));
  return (
    <div className="space-y-3">
      {error && (
        <Alert>
          <WifiOffIcon aria-hidden />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ScansTable scans={scans} />
    </div>
  );
}
