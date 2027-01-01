"use client";

import { GitMergeIcon, GitPullRequestCreateArrowIcon, RefreshCwIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  acceptPullRequestAction,
  createPullRequestAction,
  declinePullRequestAction,
  retryPullRequestAction,
  syncPullRequestAction,
} from "@/app/(app)/pull-requests/actions";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

interface CreatePullRequestButtonProps {
  patchId: string;
  flagKey: string;
  repositoryFullName: string;
  baseBranch: string;
  files: string[];
}

/**
 * The explicit approval to open a PR: a confirmation dialog that requires
 * ticking the approval box and typing the flag key. Nothing is sent before.
 */
export function CreatePullRequestButton({ patchId, flagKey, repositoryFullName, baseBranch, files }: CreatePullRequestButtonProps) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.create");
  const [approved, setApproved] = useState(false);
  const [typed, setTyped] = useState("");
  const [draft, setDraft] = useState(false);
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  const ready = approved && typed.trim() === flagKey;

  function create() {
    startTransition(async () => {
      const result = await createPullRequestAction({ orgId: organization.id, patchId, approve: approved, confirmFlagKey: typed.trim(), draft });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      if (result.data.status === "open") toast.success("Pull request opened");
      else if (result.data.status === "failed") toast.error(result.data.error?.message ?? "Creating the pull request failed. You can retry.");
      else toast.success("Pull request is being created");
    });
  }

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (open) {
          setApproved(false);
          setTyped("");
          setDraft(false);
        }
      }}
    >
      <AlertDialogTrigger asChild>
        <Button disabled={pending}>
          {pending ? <Spinner /> : <GitPullRequestCreateArrowIcon aria-hidden />}
          Create pull request…
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Create a cleanup pull request?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                This creates a branch in <strong>{repositoryFullName}</strong>, commits the approved diff ({files.length} file{files.length === 1 ? "" : "s"}) and opens a pull request against{" "}
                <strong>{baseBranch}</strong>. Nothing is merged; your team reviews and merges it on GitHub.
              </p>
              <p>If any file changed on {baseBranch} since the diff was approved, nothing is committed.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="accent-primary mt-0.5 size-4" checked={approved} onChange={(e) => setApproved(e.target.checked)} />I approve creating this pull request.
        </label>
        <div className="grid gap-1.5">
          <Label htmlFor="confirm-flag-key">
            Type <span className="font-mono">{flagKey}</span> to confirm
          </Label>
          <Input id="confirm-flag-key" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="accent-primary size-4" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
          Open as a draft
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!ready || pending} onClick={create}>
            Create pull request
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RetryPullRequestButton({ pullRequestId }: { pullRequestId: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.create");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" disabled={pending}>
          {pending ? <Spinner /> : <RotateCcwIcon aria-hidden />}
          Retry
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Retry creating this pull request?</AlertDialogTitle>
          <AlertDialogDescription>The approved diff is verified again and creation resumes from the step that failed.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() =>
              startTransition(async () => {
                const result = await retryPullRequestAction({ orgId: organization.id, pullRequestId });
                if (!result.ok) toast.error(result.error.message);
                else if (result.data.status === "open") toast.success("Pull request opened");
                else toast.error(result.data.error?.message ?? "The retry failed.");
              })
            }
          >
            Retry
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function SyncPullRequestButton({ pullRequestId }: { pullRequestId: string }) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.create");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={pending}
      aria-label="Refresh status from GitHub"
      onClick={() =>
        startTransition(async () => {
          const result = await syncPullRequestAction({ orgId: organization.id, pullRequestId });
          if (!result.ok) toast.error(result.error.message);
          else toast.success(result.data.changed ? `Status updated: ${result.data.status}` : "Status is up to date");
        })
      }
    >
      {pending ? <Spinner /> : <RefreshCwIcon aria-hidden />}
      Sync
    </Button>
  );
}

interface DecisionProps {
  pullRequestId: string;
  flagKey: string;
  externalNumber: number | null;
  baseBranch: string;
  headCommitSha: string | null;
}

/**
 * Accept = merge on GitHub. Requires ticking the confirmation and typing the
 * flag key; the server then re-verifies the PR on GitHub (same reviewed head
 * commit, mergeable, checks and protection satisfied) before merging. Success
 * is shown only when GitHub confirmed the merge.
 */
export function AcceptPullRequestButton({ pullRequestId, flagKey, externalNumber, baseBranch, headCommitSha }: DecisionProps) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.merge");
  const [approved, setApproved] = useState(false);
  const [typed, setTyped] = useState("");
  const [method, setMethod] = useState<"squash" | "merge" | "rebase">("squash");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  const ready = approved && typed.trim() === flagKey;

  function accept() {
    startTransition(async () => {
      const result = await acceptPullRequestAction({ orgId: organization.id, pullRequestId, approve: approved, confirmFlagKey: typed.trim(), mergeMethod: method });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success(result.data.alreadyMerged ? "This pull request was already merged" : `Merged${result.data.mergeCommitSha ? ` as ${result.data.mergeCommitSha.slice(0, 7)}` : ""}`);
    });
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="sm" disabled={pending}>
          {pending ? <Spinner /> : <GitMergeIcon aria-hidden />}
          Accept and merge
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge pull request #{externalNumber} into {baseBranch}?</AlertDialogTitle>
          <AlertDialogDescription>
            ScanCodeFlag re-checks the pull request on GitHub first and merges only commit{" "}
            <span className="font-mono">{headCommitSha?.slice(0, 7) ?? "?"}</span>, the one that was reviewed. GitHub&apos;s branch protection,
            required reviews and required checks still apply and can refuse the merge.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="accent-primary mt-0.5 size-4" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
            I accept this cleanup and want it merged.
          </label>
          <div className="space-y-1.5">
            <Label htmlFor={`merge-method-${pullRequestId}`}>Merge method</Label>
            <select
              id={`merge-method-${pullRequestId}`}
              className="border-input bg-background h-9 w-full rounded-md border px-2 text-sm"
              value={method}
              onChange={(e) => setMethod(e.target.value as typeof method)}
            >
              <option value="squash">Squash and merge</option>
              <option value="merge">Create a merge commit</option>
              <option value="rebase">Rebase and merge</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`merge-confirm-${pullRequestId}`}>
              Type <span className="font-mono">{flagKey}</span> to confirm
            </Label>
            <Input id={`merge-confirm-${pullRequestId}`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!ready || pending} onClick={accept}>
            Merge
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Decline = never merged by ScanCodeFlag. Optionally closes the PR on GitHub;
 * otherwise it stays open there for discussion. Nothing is reverted.
 */
export function DeclinePullRequestButton({ pullRequestId, externalNumber }: Pick<DecisionProps, "pullRequestId" | "externalNumber">) {
  const { organization } = useWorkspace();
  const allowed = useCan("pr.merge");
  const [close, setClose] = useState(true);
  const [reason, setReason] = useState("");
  const [pending, startTransition] = useTransition();
  if (!allowed) return null;
  const ready = reason.trim().length >= 3;

  function decline() {
    startTransition(async () => {
      const result = await declinePullRequestAction({ orgId: organization.id, pullRequestId, confirm: true, closeOnGitHub: close, reason: reason.trim() });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success(result.data.closedOnGitHub ? "Declined and closed on GitHub" : "Declined; the pull request stays open on GitHub");
    });
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={pending}>
          {pending ? <Spinner /> : <XIcon aria-hidden />}
          Decline
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Decline pull request{externalNumber ? ` #${externalNumber}` : ""}?</AlertDialogTitle>
          <AlertDialogDescription>
            ScanCodeFlag will never merge it, and its patch is rejected. Nothing is reverted on any branch.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="accent-primary mt-0.5 size-4" checked={close} onChange={(e) => setClose(e.target.checked)} />
            Close the pull request on GitHub (untick to leave it open for discussion)
          </label>
          <div className="space-y-1.5">
            <Label htmlFor={`decline-reason-${pullRequestId}`}>Reason</Label>
            <Input id={`decline-reason-${pullRequestId}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!ready || pending} onClick={decline}>
            Decline
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
