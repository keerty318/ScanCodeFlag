"use client";

import { CheckCheckIcon, FileDiffIcon, XIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { approvePatchAction, generatePatchAction, rejectPatchAction } from "@/app/(app)/findings/actions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useCan, useWorkspace } from "@/hooks/use-workspace";
import { PATCH_STATUS_LABELS } from "@/lib/patches/view";
import type { PatchStatus } from "@/domain/models/patch";

/** Generates a patch for the files the user selects ("approved files"). */
export function GeneratePatchButton({ findingId, candidateFiles, hasPatch }: { findingId: string; candidateFiles: string[]; hasPatch: boolean }) {
  const { organization } = useWorkspace();
  const allowed = useCan("patches.generate");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>(candidateFiles);
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;

  function generate() {
    startTransition(async () => {
      const result = await generatePatchAction({ orgId: organization.id, findingId, files: selected });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setOpen(false);
      const status = result.data.status;
      if (status === "ready") toast.success("Patch generated. Review the diff before approving.");
      else toast.warning(`Patch ${PATCH_STATUS_LABELS[status].toLowerCase()}. See the details below.`);
    });
  }

  const toggle = (path: string) => setSelected((s) => (s.includes(path) ? s.filter((p) => p !== path) : [...s, path]));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSelected(candidateFiles);
      }}
    >
      <DialogTrigger asChild>
        <Button variant={hasPatch ? "outline" : "default"} disabled={!candidateFiles.length}>
          <FileDiffIcon aria-hidden /> {hasPatch ? "Regenerate patch…" : "Generate cleanup patch…"}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Generate a cleanup patch</DialogTitle>
          <DialogDescription>
            The patch is a preview: nothing in the repository changes. Only the files you select are read and modified, and only supported, safe transformations are applied. Anything uncertain
            is left for manual review.
          </DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">Files to modify ({selected.length} of {candidateFiles.length})</legend>
          <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-2">
            {candidateFiles.map((path) => (
              <label key={path} className="hover:bg-muted/50 flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm">
                <input type="checkbox" className="accent-primary size-4" checked={selected.includes(path)} onChange={() => toggle(path)} />
                <span className="truncate font-mono text-xs" title={path}>
                  {path}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={generate} disabled={pending || !selected.length}>
            {pending && <Spinner />}
            Generate patch
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Approve (explicit confirmation of the reviewed diff) or reject a patch. */
export function PatchDecisionButtons({
  patchId,
  status,
  findingApproved,
  current,
  summary,
}: {
  patchId: string;
  status: PatchStatus;
  findingApproved: boolean;
  current: boolean;
  summary: string;
}) {
  const { organization } = useWorkspace();
  const allowed = useCan("cleanup.approve");
  const [reviewed, setReviewed] = useState(false);
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;

  const canApprove = status === "ready" && findingApproved && current;
  const canReject = status === "ready" || status === "needs_review" || status === "approved";

  function approve() {
    startTransition(async () => {
      const result = await approvePatchAction({ orgId: organization.id, patchId, reviewedDiff: reviewed, note: note.trim() || undefined });
      if (!result.ok) toast.error(result.error.message);
      else toast.success("Patch approved. No pull request has been created.");
    });
  }

  function reject() {
    startTransition(async () => {
      const result = await rejectPatchAction({ orgId: organization.id, patchId, reason: reason.trim() });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setRejectOpen(false);
      toast.success("Patch rejected");
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {status === "ready" && (
        <AlertDialog
          onOpenChange={(open) => {
            if (open) {
              setReviewed(false);
              setNote("");
            }
          }}
        >
          <AlertDialogTrigger asChild>
            <Button disabled={pending || !canApprove}>
              <CheckCheckIcon aria-hidden /> Approve patch
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Approve this patch?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>{summary}</p>
                  <p>Approval records your decision on this exact diff. It does not change the repository or open a pull request; that is a separate step with its own confirmation.</p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="accent-primary mt-0.5 size-4" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
              I reviewed every change in the diff.
            </label>
            <div className="grid gap-1.5">
              <Label htmlFor="approve-note">Note (optional)</Label>
              <Textarea id="approve-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction disabled={!reviewed || pending} onClick={approve}>
                Approve patch
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {canReject && (
        <Dialog
          open={rejectOpen}
          onOpenChange={(open) => {
            setRejectOpen(open);
            if (open) setReason("");
          }}
        >
          <DialogTrigger asChild>
            <Button variant="outline" disabled={pending}>
              <XIcon aria-hidden /> Reject patch…
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Reject this patch?</DialogTitle>
              <DialogDescription>The patch stays in the history with your reason. You can generate a new one later.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor="reject-reason">Reason</Label>
              <Textarea id="reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Required" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setRejectOpen(false)}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={pending || reason.trim().length < 3} onClick={reject}>
                {pending && <Spinner />}
                Reject patch
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {status === "ready" && !findingApproved && <p className="text-muted-foreground w-full text-xs">Approve the cleanup for this finding (in Actions) before approving the patch.</p>}
      {status === "ready" && !current && <p className="text-muted-foreground w-full text-xs">The flag was re-analysed after this patch was generated. Regenerate it before approving.</p>}
    </div>
  );
}
