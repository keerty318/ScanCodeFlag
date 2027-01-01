"use client";

import { CircleAlertIcon, DownloadIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { RowError } from "@/domain/models/usage-import";
import { toCsv } from "@/domain/usage/csv";

export interface ImportErrorsProps {
  fileName: string;
  errors: RowError[];
  errorCount: number;
  fileError: { code: string; message: string } | null;
}

/** Errors CSV for download; cells are escaped against spreadsheet formula injection. */
export function errorsCsv(errors: RowError[]): string {
  return toCsv(["row", "field", "message"], errors.map((e) => [e.row, e.field ?? "", e.message]));
}

function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function ImportErrorsDialog({ fileName, errors, errorCount, fileError }: ImportErrorsProps) {
  const label = fileError ? "View error" : `View ${errorCount.toLocaleString()} ${errorCount === 1 ? "error" : "errors"}`;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="link" size="sm" className="h-auto p-0">
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import errors</DialogTitle>
          <DialogDescription>{fileName}</DialogDescription>
        </DialogHeader>
        {fileError && (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden />
            <AlertDescription>{fileError.message}</AlertDescription>
          </Alert>
        )}
        {errors.length > 0 && (
          <>
            <div className="max-h-96 overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-20">Row</TableHead>
                    <TableHead className="w-36">Field</TableHead>
                    <TableHead>Problem</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {errors.map((e, i) => (
                    <TableRow key={`${e.row}-${e.field}-${i}`}>
                      <TableCell className="tabular-nums">{e.row}</TableCell>
                      <TableCell className="font-mono text-xs">{e.field ?? "—"}</TableCell>
                      <TableCell>{e.message}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-muted-foreground text-sm">
                {errorCount > errors.length
                  ? `Showing the first ${errors.length} of ${errorCount.toLocaleString()} errors.`
                  : "CSV rows are numbered like a spreadsheet (header = row 1); JSON rows by position."}
              </p>
              <Button variant="outline" size="sm" onClick={() => download(`${fileName}-errors.csv`, errorsCsv(errors))}>
                <DownloadIcon aria-hidden /> Download errors
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
