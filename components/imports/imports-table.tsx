import { ImportErrorsDialog } from "@/components/imports/import-errors-dialog";
import { ImportStatusBadge } from "@/components/imports/import-status-badge";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { RowError, UsageImportFormat, UsageImportStatus } from "@/domain/models/usage-import";
import { formatRelative } from "@/lib/format";

export interface ImportRow {
  id: string;
  fileName: string;
  format: UsageImportFormat;
  status: UsageImportStatus;
  totalRows: number | null;
  validRows: number | null;
  invalidRows: number | null;
  errorCount: number;
  errors: RowError[];
  error: { code: string; message: string } | null;
  createdAt: string;
  /** Observation period of the valid rows (ISO dates), when known. */
  observedFrom?: string | null;
  observedTo?: string | null;
}

const day = (iso: string) => iso.slice(0, 10);

const count = (n: number | null) => (n === null ? "—" : n.toLocaleString());

export function ImportsTable({ rows, now }: { rows: ImportRow[]; now: Date }) {
  return (
    <div className="rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>File</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Rows</TableHead>
            <TableHead className="text-right">Valid</TableHead>
            <TableHead className="text-right">Invalid</TableHead>
            <TableHead className="hidden md:table-cell">Errors</TableHead>
            <TableHead className="hidden lg:table-cell">Observation period</TableHead>
            <TableHead className="hidden sm:table-cell">Created</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <div className="flex items-center gap-2">
                  <span className="max-w-56 truncate font-medium" title={row.fileName}>
                    {row.fileName}
                  </span>
                  <Badge variant="outline" className="uppercase">
                    {row.format}
                  </Badge>
                </div>
              </TableCell>
              <TableCell>
                <ImportStatusBadge status={row.status} />
              </TableCell>
              <TableCell className="text-right tabular-nums">{count(row.totalRows)}</TableCell>
              <TableCell className="text-right tabular-nums">{count(row.validRows)}</TableCell>
              <TableCell className="text-right tabular-nums">{count(row.invalidRows)}</TableCell>
              <TableCell className="hidden md:table-cell">
                {row.error || row.errorCount > 0 ? (
                  <ImportErrorsDialog fileName={row.fileName} errors={row.errors} errorCount={row.errorCount} fileError={row.error} />
                ) : (
                  <span className="text-muted-foreground">None</span>
                )}
              </TableCell>
              <TableCell className="text-muted-foreground hidden tabular-nums lg:table-cell">
                {row.observedFrom && row.observedTo ? `${day(row.observedFrom)} – ${day(row.observedTo)}` : "—"}
              </TableCell>
              <TableCell className="text-muted-foreground hidden sm:table-cell" title={new Date(row.createdAt).toLocaleString()}>
                {formatRelative(row.createdAt, now)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
