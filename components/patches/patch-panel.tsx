import { CircleCheckIcon, CircleSlashIcon, CircleXIcon, ShieldAlertIcon } from "lucide-react";
import { GeneratePatchButton, PatchDecisionButtons } from "@/components/patches/patch-actions";
import { DiffViewer } from "@/components/patches/diff-viewer";
import {
  AcceptPullRequestButton,
  CreatePullRequestButton,
  DeclinePullRequestButton,
  RetryPullRequestButton,
} from "@/components/pull-requests/pull-request-actions";
import { PullRequestLink, PullRequestStatusBadge } from "@/components/pull-requests/pull-requests-table";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import type { PatchStatus } from "@/domain/models/patch";
import { PATCH_STATUS_LABELS, type PatchView } from "@/lib/patches/view";
import type { PullRequestView } from "@/lib/pull-requests/view";
import { cn } from "@/lib/utils";

const STATUS_TONES: Record<PatchStatus, string> = {
  blocked: "bg-red-500/15 text-red-700 dark:text-red-400",
  needs_review: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  ready: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  approved: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  rejected: "bg-muted text-muted-foreground",
  superseded: "bg-muted text-muted-foreground",
  stale: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
};

export function PatchStatusBadge({ status }: { status: PatchStatus }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", STATUS_TONES[status])}>
      {PATCH_STATUS_LABELS[status]}
    </Badge>
  );
}

/** Latest cleanup patch for a finding: status, safety results, validation and diff. */
export function PatchPanel({
  findingId,
  candidateFiles,
  patch,
  findingApproved,
  pullRequest = null,
  repository = null,
}: {
  findingId: string;
  candidateFiles: string[];
  patch: PatchView | null;
  findingApproved: boolean;
  pullRequest?: PullRequestView | null;
  repository?: { fullName: string; baseBranch: string } | null;
}) {
  if (!patch) {
    return (
      <div className="space-y-3">
        <p className="text-muted-foreground text-sm">
          {candidateFiles.length
            ? "Generate a patch to preview the code change. Nothing in the repository changes until a pull request is created and merged in a later step."
            : "This flag has no code references, so there is no code to clean up."}
        </p>
        <GeneratePatchButton findingId={findingId} candidateFiles={candidateFiles} hasPatch={false} />
      </div>
    );
  }

  const skipped = patch.files.filter((f) => f.status === "skipped");
  const failedChecks = patch.validation.checks.filter((c) => !c.passed);
  const summaryText = `${patch.summary.filesChanged} file(s) changed, +${patch.summary.additions} −${patch.summary.deletions}, keeping the ${patch.keptValue ? "enabled" : "disabled"} code path.`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <PatchStatusBadge status={patch.status} />
        {patch.status !== "blocked" && <span className="text-muted-foreground text-sm">{summaryText}</span>}
        {patch.status !== "blocked" && (
          <span className="text-muted-foreground text-xs">
            from commit{" "}
            {patch.baseCommitSha ? (
              <span className="font-mono" title={patch.baseCommitSha}>
                {patch.baseCommitSha.slice(0, 7)}
              </span>
            ) : (
              "unknown"
            )}
          </span>
        )}
      </div>

      {patch.warnings.length > 0 && (
        <Alert>
          <CircleSlashIcon aria-hidden />
          <AlertTitle>Check before approving</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {patch.warnings.map((w) => (
                <li key={w.code}>{w.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {patch.blockers.length > 0 && (
        <Alert variant="destructive">
          <ShieldAlertIcon aria-hidden />
          <AlertTitle>No patch was generated</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {patch.blockers.map((b) => (
                <li key={b.code}>{b.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {skipped.length > 0 && (
        <Alert>
          <CircleSlashIcon aria-hidden />
          <AlertTitle>Needs manual review: {skipped.length} file(s) were left unchanged</AlertTitle>
          <AlertDescription>
            <ul className="space-y-1">
              {skipped.map((f) => (
                <li key={f.path}>
                  <span className="font-mono text-xs">{f.path}</span>
                  <ul className="list-disc pl-5">
                    {f.issues.map((i, n) => (
                      <li key={n}>
                        {i.message}
                        {i.line ? ` (line ${i.line})` : ""}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {patch.validation.checks.length > 0 && (
        <details className="rounded-lg border px-3 py-2 text-sm" open={failedChecks.length > 0}>
          <summary className="cursor-pointer font-medium">
            Validation: {failedChecks.length ? `${failedChecks.length} check(s) failed` : `all ${patch.validation.checks.length} checks passed`}
          </summary>
          <ul className="mt-2 space-y-1">
            {patch.validation.checks.map((c, i) => (
              <li key={i} className="flex items-start gap-2">
                {c.passed ? (
                  <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-label="Passed" />
                ) : (
                  <CircleXIcon className="text-destructive mt-0.5 size-4 shrink-0" aria-label="Failed" />
                )}
                <span>
                  <span className="font-mono text-xs">{c.path}</span> · {c.message}
                </span>
              </li>
            ))}
          </ul>
          {patch.validation.skipped.length > 0 && (
            <ul className="text-muted-foreground mt-2 space-y-1 border-t pt-2" aria-label="Checks not run">
              {patch.validation.skipped.map((c) => (
                <li key={c.code} className="flex items-start gap-2">
                  <CircleSlashIcon className="mt-0.5 size-4 shrink-0" aria-label="Not run" />
                  <span>{c.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}

      {patch.files.some((f) => f.transformations.length > 0) && (
        <details className="rounded-lg border px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">Transformations ({patch.summary.transformations})</summary>
          <ul className="mt-2 space-y-1">
            {patch.files.flatMap((f) =>
              f.transformations.map((t, i) => (
                <li key={`${f.path}-${i}`}>
                  <span className="font-mono text-xs">
                    {f.path}:{t.line}
                  </span>{" "}
                  · {t.description}
                </li>
              )),
            )}
            {patch.files
              .filter((f) => f.removedImports.length)
              .map((f) => (
                <li key={`${f.path}-imports`}>
                  <span className="font-mono text-xs">{f.path}</span> · Removed unused imports: {f.removedImports.join(", ")}
                </li>
              ))}
          </ul>
        </details>
      )}

      {patch.diff && <DiffViewer diff={patch.diff} truncated={patch.diffTruncated} />}

      {patch.status === "approved" && (
        <div className="space-y-3 rounded-lg border p-3">
          <p className="text-sm text-emerald-700 dark:text-emerald-400">
            Diff approved {patch.approvedAt ? new Date(patch.approvedAt).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }) : ""}.
          </p>
          {pullRequest ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>Pull request:</span>
              <PullRequestStatusBadge status={pullRequest.status} />
              <PullRequestLink pr={pullRequest} />
              {pullRequest.status === "failed" && pullRequest.error && <span className="text-destructive">{pullRequest.error.message}</span>}
              {pullRequest.status === "failed" && pullRequest.error?.code !== "BASE_CHANGED" && <RetryPullRequestButton pullRequestId={pullRequest.id} />}
              {pullRequest.status === "open" && pullRequest.mergeError && <span className="text-destructive">Merge refused: {pullRequest.mergeError.message}</span>}
              {pullRequest.status === "open" && pullRequest.decision !== "declined" && (
                <>
                  <AcceptPullRequestButton
                    pullRequestId={pullRequest.id}
                    flagKey={pullRequest.flagKey ?? ""}
                    externalNumber={pullRequest.externalNumber}
                    baseBranch={pullRequest.baseBranch}
                    headCommitSha={pullRequest.headCommitSha}
                  />
                  <DeclinePullRequestButton pullRequestId={pullRequest.id} externalNumber={pullRequest.externalNumber} />
                </>
              )}
              {pullRequest.decision === "declined" && <span className="text-muted-foreground">Declined{pullRequest.decisionReason ? `: ${pullRequest.decisionReason}` : ""}</span>}
            </div>
          ) : repository && findingApproved && patch.current ? (
            <CreatePullRequestButton
              patchId={patch.id}
              flagKey={patch.flagKey ?? ""}
              repositoryFullName={repository.fullName}
              baseBranch={repository.baseBranch}
              files={patch.files.filter((f) => f.status === "changed").map((f) => f.path)}
            />
          ) : (
            <p className="text-muted-foreground text-sm">A pull request can be created while the cleanup is approved and the analysis is unchanged.</p>
          )}
        </div>
      )}
      {patch.status === "rejected" && patch.rejectionReason && <p className="text-muted-foreground text-sm">Rejected: {patch.rejectionReason}</p>}

      <div className="flex flex-wrap items-center gap-2 border-t pt-4">
        <PatchDecisionButtons patchId={patch.id} status={patch.status} findingApproved={findingApproved} current={patch.current} summary={summaryText} />
        <GeneratePatchButton findingId={findingId} candidateFiles={candidateFiles} hasPatch />
      </div>
    </div>
  );
}
