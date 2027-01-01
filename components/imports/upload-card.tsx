"use client";

import { CircleCheckIcon, FileUpIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, type DragEvent } from "react";
import { toast } from "sonner";
import { importUsageFileAction } from "@/app/(app)/imports/actions";
import { FormError } from "@/components/forms/form-error";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { MAX_USAGE_IMPORT_BYTES } from "@/domain/models/usage-import";
import { assertUploadSize, detectUploadFormat } from "@/domain/usage/parse-file";
import { useWorkspace } from "@/hooks/use-workspace";
import { callAction } from "@/lib/client/call-action";
import { cn } from "@/lib/utils";

type Phase =
  | { kind: "idle" }
  | { kind: "processing"; fileName: string }
  | { kind: "done"; fileName: string; validRows: number; invalidRows: number; status: "completed" | "failed" }
  | { kind: "error"; message: string };

const MAX_MB = MAX_USAGE_IMPORT_BYTES / 1024 / 1024;

export function UploadCard() {
  const { organization } = useWorkspace();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [dragging, setDragging] = useState(false);
  const busy = phase.kind === "processing";

  async function upload(file: File) {
    // Fast client-side checks; the server re-validates everything.
    try {
      detectUploadFormat(file.name, file.type);
      assertUploadSize(file.size);
    } catch (error) {
      setPhase({ kind: "error", message: (error as Error).message });
      return;
    }

    // One request: the server validates and processes the file in memory, then drops it.
    setPhase({ kind: "processing", fileName: file.name });
    const form = new FormData();
    form.set("orgId", organization.id);
    form.set("file", file);
    const processed = await callAction(() => importUsageFileAction(form));
    router.refresh();
    if (!processed.ok) {
      setPhase({ kind: "error", message: processed.error.message });
      return;
    }
    const { status, validRows, invalidRows } = processed.data;
    setPhase({ kind: "done", fileName: file.name, status, validRows, invalidRows });
    if (status === "completed") {
      toast.success(`Imported ${validRows.toLocaleString()} rows${invalidRows ? ` (${invalidRows.toLocaleString()} invalid)` : ""}`);
    } else {
      toast.error("Import failed. See the errors in the list below.");
    }
  }

  function onFiles(files: FileList | null) {
    const file = files?.[0];
    if (file && !busy) void upload(file);
    if (inputRef.current) inputRef.current.value = "";
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    onFiles(event.dataTransfer.files);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Upload usage logs</CardTitle>
        <CardDescription>
          CSV or JSON, up to {MAX_MB} MB and 100,000 rows. Files are validated and processed in memory on the server and never stored;
          only per-flag totals and row errors are kept.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!busy) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            "flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors",
            dragging ? "border-primary bg-primary/5" : "border-border",
          )}
        >
          <FileUpIcon className="text-muted-foreground size-8" aria-hidden />
          <p className="text-sm">
            Drag a file here, or{" "}
            <button
              type="button"
              className="text-primary font-medium underline-offset-4 hover:underline disabled:opacity-50"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
            >
              browse
            </button>
          </p>
          <input
            ref={inputRef}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            className="sr-only"
            aria-label="Usage log file"
            onChange={(e) => onFiles(e.target.files)}
            disabled={busy}
          />
        </div>

        {phase.kind === "processing" && (
          <p className="flex items-center gap-2 text-sm" aria-live="polite">
            <Spinner /> Uploading and processing {phase.fileName}…
          </p>
        )}
        {phase.kind === "done" && (
          <p className="flex items-center gap-2 text-sm" aria-live="polite">
            <CircleCheckIcon className={cn("size-4", phase.status === "completed" ? "text-emerald-600" : "text-destructive")} aria-hidden />
            {phase.status === "completed"
              ? `${phase.fileName}: ${phase.validRows.toLocaleString()} valid, ${phase.invalidRows.toLocaleString()} invalid rows.`
              : `${phase.fileName} failed. Check its errors below.`}
          </p>
        )}
        {phase.kind === "error" && <FormError message={phase.message} />}
      </CardContent>
    </Card>
  );
}
