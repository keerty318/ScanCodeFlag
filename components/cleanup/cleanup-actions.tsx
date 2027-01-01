"use client";

import { CheckCheckIcon, EyeIcon, GitPullRequestIcon, RefreshCwIcon, RotateCcwIcon, SparklesIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  acceptCleanupAction,
  leaveOutCleanupItemAction,
  explainCodeFindingAction,
  proposeCleanupAction,
  rejectCleanupAction,
  reopenCodeFindingAction,
  syncCleanupPullRequestAction,
} from "@/app/(app)/cleanup/actions";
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

/** Builds a proposal from the scanned commit. Nothing is written to GitHub. */
export function PreviewDeletionButton({ codeFindingIds, label = "Preview deletion", disabled = false }: { codeFindingIds: string[]; label?: string; disabled?: boolean }) {
  const { organization } = useWorkspace();
  const allowed = useCan("patches.generate");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <Button
      disabled={pending || disabled || !codeFindingIds.length}
      onClick={() =>
        startTransition(async () => {
          const result = await proposeCleanupAction({ orgId: organization.id, codeFindingIds });
          if (!result.ok) {
            toast.error(result.error.message);
            return;
          }
          toast.success(result.data.status === "ready" ? "Proposal ready for review. Nothing has changed on GitHub." : "Proposal blocked: see why below. Nothing has changed on GitHub.");
          router.push(`/cleanup/${codeFindingIds[0]}?proposal=${result.data.patchId}`);
        })
      }
    >
      {pending ? <Spinner /> : <EyeIcon aria-hidden />} {pending ? "Preparing…" : label}
    </Button>
  );
}

/** Explicit acceptance: branch from the analysed commit, one commit, a pull request. Never pushes to the base branch. */
export function AcceptCleanupButton({ patchId, summary, baseBranch, baseCommitSha, repositoryFullName }: { patchId: string; summary: string; baseBranch: string; baseCommitSha: string | null; repositoryFullName: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.create");
  const [reviewed, setReviewed] = useState(false);
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;

  function accept() {
    startTransition(async () => {
      const result = await acceptCleanupAction({ orgId: organization.id, patchId, reviewedDiff: reviewed });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      const r = result.data;
      if (r.stale) toast.error(r.error?.message ?? "The repository changed. Rescan and review a new proposal.");
      else if (r.status === "open") toast.success("Pull request opened on GitHub. Merge it there when you're ready.");
      else if (r.status === "failed") toast.error(`The pull request wasn't created: ${r.error?.message ?? "unknown error"}`);
      else toast.message(`Pull request status: ${r.status}`);
    });
  }

  return (
    <AlertDialog onOpenChange={(open) => open && setReviewed(false)}>
      <AlertDialogTrigger asChild>
        <Button disabled={pending}>
          {pending ? <Spinner /> : <CheckCheckIcon aria-hidden />} {pending ? "Creating pull request…" : "Accept and create pull request"}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Accept this cleanup?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>{summary}</p>
              <p>
                ScanCodeFlag will check that <span className="font-mono">{baseBranch}</span> in {repositoryFullName} still points at{" "}
                <span className="font-mono">{baseCommitSha?.slice(0, 7) ?? "the analysed commit"}</span>, then create a new branch from it, commit only these deletions and open a
                pull request. <strong>{baseBranch} itself isn&apos;t changed</strong>; nothing is merged until someone merges the pull request on GitHub.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="accent-primary mt-0.5 size-4" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
          I reviewed every deletion in the diff.
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!reviewed || pending} onClick={accept}>
            <GitPullRequestIcon aria-hidden /> Create pull request
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Rejects the proposal: nothing changes on GitHub (an unmerged PR it opened is closed). */
export function RejectCleanupButton({ patchId, hasOpenPullRequest }: { patchId: string; hasOpenPullRequest: boolean }) {
  const { organization } = useWorkspace();
  const allowed = useCan("cleanup.approve");
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;

  function reject() {
    startTransition(async () => {
      const result = await rejectCleanupAction({ orgId: organization.id, patchId, reason: reason.trim() || undefined });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setOpen(false);
      toast.success(result.data.closedPullRequest ? "Rejected. The unmerged pull request was closed; the code stays as it was." : "Rejected. Nothing changed on GitHub.");
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setReason("");
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" disabled={pending}>
          <XIcon aria-hidden /> Reject…
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reject this cleanup?</DialogTitle>
          <DialogDescription>
            {hasOpenPullRequest
              ? "The pull request ScanCodeFlag opened will be closed without merging. The repository's code stays exactly as it is."
              : "The proposal is discarded. Nothing was changed in the repository, so nothing needs to be restored."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="reject-reason">Reason (optional)</Label>
          <Textarea id="reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. loaded dynamically by the plugin system" />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={pending} onClick={reject}>
            {pending && <Spinner />} Reject cleanup
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Rejects one change of a multi-item proposal; the others are proposed again for review. Nothing changes on GitHub. */
export function LeaveOutItemButton({ patchId, codeFindingId, label }: { patchId: string; codeFindingId: string; label: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("cleanup.approve");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;

  function leaveOut() {
    startTransition(async () => {
      const result = await leaveOutCleanupItemAction({ orgId: organization.id, patchId, codeFindingId, reason: reason.trim() || undefined });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setOpen(false);
      toast.success("Left out and kept in the code. Review the updated proposal; nothing changed on GitHub.");
      router.push(`/cleanup/${encodeURIComponent(codeFindingId)}?proposal=${encodeURIComponent(result.data.patchId)}`);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setReason("");
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" disabled={pending} aria-label={`Leave ${label} out of this cleanup`}>
          <XIcon aria-hidden /> Leave out…
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Leave {label} out?</DialogTitle>
          <DialogDescription>
            This change is rejected and the code stays. The other changes are proposed again, re-checked against the scanned commit, for you to review before anything is accepted. Nothing is changed on GitHub.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor={`leave-out-reason-${codeFindingId}`}>Reason (optional)</Label>
          <Textarea id={`leave-out-reason-${codeFindingId}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. used by an external plugin" />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={pending} onClick={leaveOut}>
            {pending && <Spinner />} Leave out and keep the code
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ExplainButton({ codeFindingId, hasSummary }: { codeFindingId: string; hasSummary: boolean }) {
  const { organization } = useWorkspace();
  const allowed = useCan("findings.manage");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const result = await explainCodeFindingAction({ orgId: organization.id, codeFindingId });
          if (!result.ok) toast.error(result.error.message);
          else if (result.data.status === "disabled") toast.message("AI is turned off for this organization (Settings → AI explanations).");
          else if (result.data.status === "unavailable") toast.error("AI is enabled but no AI provider is configured on this server.");
          else if (result.data.status === "failed") toast.error("The AI explanation failed; the deterministic evidence is unchanged.");
          else toast.success("AI explanation added.");
        })
      }
    >
      {pending ? <Spinner /> : <SparklesIcon aria-hidden />} {hasSummary ? "Explain again" : "Explain with AI"}
    </Button>
  );
}

export function ReopenButton({ codeFindingId }: { codeFindingId: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("findings.manage");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const result = await reopenCodeFindingAction({ orgId: organization.id, codeFindingId });
          if (!result.ok) toast.error(result.error.message);
          else toast.success("Reopened for review.");
        })
      }
    >
      <RotateCcwIcon aria-hidden /> Reopen
    </Button>
  );
}

export function RefreshPullRequestButton({ pullRequestId }: { pullRequestId: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.create");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const result = await syncCleanupPullRequestAction({ orgId: organization.id, pullRequestId });
          if (!result.ok) toast.error(result.error.message);
          else toast.success(result.data.changed ? `Status updated from GitHub: ${result.data.status}.` : "Already up to date with GitHub.");
        })
      }
    >
      {pending ? <Spinner /> : <RefreshCwIcon aria-hidden />} Refresh from GitHub
    </Button>
  );
}
