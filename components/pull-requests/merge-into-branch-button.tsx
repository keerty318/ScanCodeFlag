"use client";

import { GitMergeIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { acceptPullRequestAction } from "@/app/(app)/pull-requests/actions";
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

type Method = "merge" | "squash" | "rebase";
const METHOD_LABELS: Record<Method, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

export interface MergeIntoBranchButtonProps {
  pullRequestId: string;
  externalNumber: number | null;
  repositoryFullName: string;
  baseBranch: string;
  headCommitSha: string | null;
  /** From GitHub just now: whether every condition is met. */
  ready: boolean;
  requiresNoChecksAck: boolean;
  method: Method | null;
  allowedMethods: Method[] | null;
}

/**
 * "Merge into <branch>": merges the cleanup pull request on GitHub after an
 * explicit confirmation (tick + type the target branch). The server re-reads
 * the pull request from GitHub and re-checks everything before merging, and
 * success is shown only after GitHub confirms the merge.
 */
export function MergeIntoBranchButton(props: MergeIntoBranchButtonProps) {
  const {
    pullRequestId,
    externalNumber,
    repositoryFullName,
    baseBranch,
    headCommitSha,
    ready,
    requiresNoChecksAck,
  } = props;
  const { organization } = useWorkspace();
  const router = useRouter();
  const allowed = useCan("pr.merge");
  const [understood, setUnderstood] = useState(false);
  const [noChecksOk, setNoChecksOk] = useState(false);
  const [typed, setTyped] = useState("");
  const methods = props.allowedMethods ?? (["squash", "merge", "rebase"] as Method[]);
  const [method, setMethod] = useState<Method | null>(props.method);
  const [pending, startTransition] = useTransition();
  if (!allowed)
    return <p className="text-muted-foreground text-sm">Only maintainers and admins can merge.</p>;
  const confirmed =
    understood &&
    typed.trim() === baseBranch &&
    (!requiresNoChecksAck || noChecksOk) &&
    method !== null;

  function merge() {
    startTransition(async () => {
      const result = await acceptPullRequestAction({
        orgId: organization.id,
        pullRequestId,
        approve: understood,
        confirmFlagKey: typed.trim(),
        mergeMethod: method ?? undefined,
        acknowledgeNoChecks: noChecksOk,
      });
      if (!result.ok) {
        toast.error(result.error.message);
        router.refresh();
        return;
      }
      toast.success(
        result.data.alreadyMerged
          ? "GitHub reports this pull request is already merged."
          : `Merged into ${baseBranch}${result.data.mergeCommitSha ? ` as ${result.data.mergeCommitSha.slice(0, 7)}` : ""}. GitHub confirmed the merge.`,
      );
      router.refresh();
    });
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button disabled={pending || !ready}>
          {pending ? <Spinner /> : <GitMergeIcon aria-hidden />}
          Merge into {baseBranch}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Merge pull request #{externalNumber} into {baseBranch}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            This updates <span className="font-mono">{baseBranch}</span> in the actual GitHub
            repository <span className="font-mono">{repositoryFullName}</span>. ScanCodeFlag
            re-checks the pull request on GitHub first and merges only the reviewed commit{" "}
            <span className="font-mono">{headCommitSha?.slice(0, 7) ?? "?"}</span>. Branch
            protection, required reviews and required checks still apply. A merge can only be undone
            by reverting it on GitHub.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="accent-primary mt-0.5 size-4"
              checked={understood}
              onChange={(e) => setUnderstood(e.target.checked)}
            />
            I understand this merges the cleanup into {baseBranch} on GitHub.
          </label>
          {requiresNoChecksAck && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="accent-primary mt-0.5 size-4"
                checked={noChecksOk}
                onChange={(e) => setNoChecksOk(e.target.checked)}
              />
              No CI checks ran for this pull request (no tests, lint, type check or build results).
              Merge anyway.
            </label>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={`merge-method-${pullRequestId}`}>Merge method</Label>
            <select
              id={`merge-method-${pullRequestId}`}
              className="border-input bg-background h-9 w-full rounded-md border px-2 text-sm"
              value={method ?? ""}
              onChange={(e) => setMethod(e.target.value as Method)}
            >
              {methods.map((m) => (
                <option key={m} value={m}>
                  {METHOD_LABELS[m]}
                </option>
              ))}
            </select>
            {props.allowedMethods && (
              <p className="text-muted-foreground text-xs">
                Only the methods this repository allows are listed.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`merge-confirm-${pullRequestId}`}>
              Type <span className="font-mono">{baseBranch}</span> to confirm
            </Label>
            <Input
              id={`merge-confirm-${pullRequestId}`}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
            />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!confirmed || pending} onClick={merge}>
            Merge into {baseBranch}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
