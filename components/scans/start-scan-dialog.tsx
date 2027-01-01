"use client";

import { PlayIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { startScanAction } from "@/app/(app)/scans/actions";
import { FormError } from "@/components/forms/form-error";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspace } from "@/hooks/use-workspace";

export interface ScannableRepository {
  id: string;
  fullName: string;
  defaultBranch: string;
  trackedBranches: string[];
}

function newIdempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function StartScanDialog({
  repositories,
  triggerLabel = "Start scan",
  triggerSize = "default",
}: {
  repositories: ScannableRepository[];
  triggerLabel?: string;
  triggerSize?: "default" | "sm";
}) {
  const { organization } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [repositoryId, setRepositoryId] = useState(repositories[0]?.id ?? "");
  const [branch, setBranch] = useState(repositories[0]?.defaultBranch ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per dialog opening: double-clicks and retried submissions create one scan.
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  const repo = useMemo(() => repositories.find((r) => r.id === repositoryId), [repositories, repositoryId]);
  const branches = repo ? [repo.defaultBranch, ...repo.trackedBranches] : [];

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next) {
      setIdempotencyKey(newIdempotencyKey());
      setError(null);
    }
  }

  async function submit() {
    if (!repo) return;
    setSubmitting(true);
    setError(null);
    const result = await startScanAction({ orgId: organization.id, repositoryId: repo.id, branch, idempotencyKey });
    setSubmitting(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    toast.success("Scan queued");
    setOpen(false);
    router.push(`/scans/${result.data.scanId}`);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button size={triggerSize} disabled={!repositories.length} aria-label={repositories.length === 1 ? `${triggerLabel}: ${repositories[0]!.fullName}` : undefined}>
          <PlayIcon aria-hidden /> {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start a scan</DialogTitle>
          <DialogDescription>Scans run in the background. You can leave this page and come back.</DialogDescription>
        </DialogHeader>
        <FormError message={error} />
        <Field>
          <FieldLabel htmlFor="scan-repository">Repository</FieldLabel>
          <Select
            value={repositoryId}
            onValueChange={(id) => {
              setRepositoryId(id);
              setBranch(repositories.find((r) => r.id === id)?.defaultBranch ?? "");
            }}
          >
            <SelectTrigger id="scan-repository" className="w-full">
              <SelectValue placeholder="Choose a repository" />
            </SelectTrigger>
            <SelectContent>
              {repositories.map((r) => (
                <SelectItem key={r.id} value={r.id}>
                  {r.fullName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="scan-branch">Branch</FieldLabel>
          <Select value={branch} onValueChange={setBranch}>
            <SelectTrigger id="scan-branch" className="w-full">
              <SelectValue placeholder="Choose a branch" />
            </SelectTrigger>
            <SelectContent>
              {branches.map((b) => (
                <SelectItem key={b} value={b}>
                  {b}
                  {b === repo?.defaultBranch ? " (default)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={!repo || !branch || submitting}>
            {submitting && <Spinner />}
            {submitting ? "Starting…" : "Start scan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
