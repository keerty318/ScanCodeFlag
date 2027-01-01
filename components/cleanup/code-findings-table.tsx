"use client";

import { ScissorsIcon } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ActionabilityBadge, CodeFindingStatusBadge, EvidenceBadge } from "@/components/cleanup/badges";
import { PreviewDeletionButton } from "@/components/cleanup/cleanup-actions";
import { EmptyState } from "@/components/shared/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { CodeFindingView } from "@/lib/cleanup/view";

/**
 * Code findings with optional multi-select: open, actionable findings of the
 * same scan can be proposed together (one proposal, one pull request).
 */
export function CodeFindingsTable({ rows, emptyTitle, emptyDescription }: { rows: CodeFindingView[]; emptyTitle: string; emptyDescription: string }) {
  const [selected, setSelected] = useState<string[]>([]);
  const selectable = (r: CodeFindingView) => r.actionable && r.status === "open";
  const selectedRows = useMemo(() => rows.filter((r) => selected.includes(r.id)), [rows, selected]);
  const sameScan = new Set(selectedRows.map((r) => r.scanId)).size <= 1;

  if (!rows.length) return <EmptyState icon={ScissorsIcon} title={emptyTitle} description={emptyDescription} />;

  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 50 ? s : [...s, id]));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-sm" aria-live="polite">
        <span className="text-muted-foreground">{selected.length ? `${selected.length} selected` : "Select open findings with strong evidence to propose them together."}</span>
        {selected.length > 0 && (
          <>
            <PreviewDeletionButton codeFindingIds={selected} label={`Preview deletion of ${selected.length}`} disabled={!sameScan} />
            {!sameScan && <span className="text-destructive">Select findings from one scan at a time.</span>}
          </>
        )}
      </div>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <span className="sr-only">Select</span>
              </TableHead>
              <TableHead>Finding</TableHead>
              <TableHead className="hidden md:table-cell">Location</TableHead>
              <TableHead>Evidence</TableHead>
              <TableHead className="hidden lg:table-cell">Proposed action</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id} className="align-top">
                <TableCell>
                  {selectable(r) && (
                    <input
                      type="checkbox"
                      className="accent-primary size-4"
                      aria-label={`Select ${r.kindLabel} ${r.symbol ?? r.filePath}`}
                      checked={selected.includes(r.id)}
                      onChange={() => toggle(r.id)}
                    />
                  )}
                </TableCell>
                <TableCell className="max-w-80">
                  <Link href={`/cleanup/${r.id}`} className="block truncate text-sm font-medium hover:underline">
                    {r.kindLabel}
                    {r.symbol ? <span className="font-mono">: {r.symbol}</span> : null}
                  </Link>
                  <div className="text-muted-foreground truncate text-xs">
                    {r.repositoryFullName} · <span className="font-mono">{r.branch}</span>
                  </div>
                  <div className="text-muted-foreground truncate font-mono text-xs md:hidden">
                    {r.filePath}:{r.startLine}
                  </div>
                </TableCell>
                <TableCell className="hidden max-w-72 truncate font-mono text-xs md:table-cell" title={r.filePath}>
                  {r.filePath}:{r.startLine}
                  {r.endLine > r.startLine ? `–${r.endLine}` : ""}
                </TableCell>
                <TableCell className="space-y-1">
                  <EvidenceBadge evidence={r.evidence} confidence={r.confidence} />
                  <div>
                    <ActionabilityBadge actionable={r.actionable} />
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground hidden text-sm lg:table-cell">{r.proposedActionLabel}</TableCell>
                <TableCell>
                  <CodeFindingStatusBadge status={r.status} resolution={r.resolution} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
