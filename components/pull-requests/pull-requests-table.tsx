import { ExternalLinkIcon, GitPullRequestIcon } from "lucide-react";
import Link from "next/link";
import {
  AcceptPullRequestButton,
  DeclinePullRequestButton,
  RetryPullRequestButton,
  SyncPullRequestButton,
} from "@/components/pull-requests/pull-request-actions";
import { EmptyState } from "@/components/shared/empty-state";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PULL_REQUEST_STATUS_LABELS, type PullRequestStatus } from "@/domain/models/pull-request";
import { formatRelative } from "@/lib/format";
import { safeExternalUrl, type PullRequestView } from "@/lib/pull-requests/view";
import { cn } from "@/lib/utils";

const TONES: Record<PullRequestStatus, string> = {
  creating: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  open: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  merged: "bg-violet-500/15 text-violet-700 dark:text-violet-400",
  closed: "bg-muted text-muted-foreground",
  failed: "bg-red-500/15 text-red-700 dark:text-red-400",
};

export function PullRequestStatusBadge({ status }: { status: PullRequestStatus }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", TONES[status])}>
      {PULL_REQUEST_STATUS_LABELS[status]}
    </Badge>
  );
}

/** CI checks GitHub reported for the PR head (ScanCodeFlag never runs repository code). */
export function ChecksSummary({ checks }: { checks: NonNullable<PullRequestView["checks"]> }) {
  const text =
    checks.state === "none"
      ? "No CI checks reported"
      : `CI: ${checks.passed} passed${checks.failed ? `, ${checks.failed} failed` : ""}${checks.pending ? `, ${checks.pending} running` : ""}`;
  return (
    <p className={cn("mt-1 text-xs", checks.state === "failure" ? "text-destructive" : "text-muted-foreground")} role="note">
      {text}
    </p>
  );
}

export function PullRequestLink({ pr }: { pr: Pick<PullRequestView, "externalUrl" | "externalNumber" | "repositoryFullName"> }) {
  const url = safeExternalUrl(pr.externalUrl);
  if (!url || !pr.externalNumber) return <span className="text-muted-foreground">—</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline">
      #{pr.externalNumber}
      <ExternalLinkIcon className="size-3" aria-hidden />
      <span className="sr-only">(opens {pr.repositoryFullName} on GitHub in a new tab)</span>
    </a>
  );
}

export function PullRequestsTable({ rows, now = new Date() }: { rows: PullRequestView[]; now?: Date }) {
  if (!rows.length) {
    return (
      <EmptyState
        icon={GitPullRequestIcon}
        title="No cleanup pull requests"
        description="Pull requests appear here after someone approves a cleanup patch and explicitly approves creating the pull request."
      />
    );
  }
  return (
    <div className="overflow-hidden rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Cleanup</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>PR</TableHead>
            <TableHead className="hidden lg:table-cell">Branch</TableHead>
            <TableHead className="hidden xl:table-cell">Commit</TableHead>
            <TableHead className="hidden md:table-cell">Updated</TableHead>
            <TableHead className="text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((pr) => (
            <TableRow key={pr.id} className="align-top">
              <TableCell className="max-w-72">
                {pr.kind === "code" ? (
                  <Link href={`/pull-requests/${pr.id}`} className="block truncate text-sm font-medium hover:underline">
                    {pr.title}
                  </Link>
                ) : (
                  <Link href={`/findings/${pr.findingId}`} className="block truncate font-mono text-sm font-medium hover:underline">
                    {pr.flagKey}
                  </Link>
                )}
                {pr.checks && pr.status === "open" && <ChecksSummary checks={pr.checks} />}
                <div className="text-muted-foreground truncate text-xs">
                  {pr.repositoryFullName} · {pr.filesChanged.length} file{pr.filesChanged.length === 1 ? "" : "s"}
                </div>
                {pr.status === "failed" && pr.error && (
                  <p className="text-destructive mt-1 text-xs" role="note">
                    {pr.error.message}
                  </p>
                )}
                {pr.status === "open" && pr.mergeError && (
                  <p className="text-destructive mt-1 text-xs" role="note">
                    Merge refused: {pr.mergeError.message}
                  </p>
                )}
                {pr.decision && (
                  <p className="text-muted-foreground mt-1 text-xs">
                    {pr.decision === "accepted" ? "Accepted" : "Declined"}
                    {pr.decisionReason ? `: ${pr.decisionReason}` : ""}
                    {pr.mergeCommitSha ? ` · merged as ${pr.mergeCommitSha.slice(0, 7)}` : ""}
                  </p>
                )}
              </TableCell>
              <TableCell>
                <PullRequestStatusBadge status={pr.status} />
              </TableCell>
              <TableCell>
                <PullRequestLink pr={pr} />
              </TableCell>
              <TableCell className="hidden font-mono text-xs lg:table-cell">
                {pr.headBranch} → {pr.baseBranch}
              </TableCell>
              <TableCell className="hidden font-mono text-xs xl:table-cell">{pr.headCommitSha ? pr.headCommitSha.slice(0, 7) : "—"}</TableCell>
              <TableCell className="text-muted-foreground hidden md:table-cell">{formatRelative(pr.updatedAt, now)}</TableCell>
              <TableCell className="space-x-1 text-right">
                {pr.status === "open" && pr.decision !== "declined" && (
                  <>
                    {pr.kind === "flag" && pr.flagKey ? (
                      <AcceptPullRequestButton pullRequestId={pr.id} flagKey={pr.flagKey} externalNumber={pr.externalNumber} baseBranch={pr.baseBranch} headCommitSha={pr.headCommitSha} />
                    ) : (
                      // Code cleanups: checks, diff and the explicit merge confirmation are on the details page.
                      <Link href={`/pull-requests/${pr.id}`} className="text-sm font-medium underline-offset-4 hover:underline">
                        Review and merge
                      </Link>
                    )}
                    <DeclinePullRequestButton pullRequestId={pr.id} externalNumber={pr.externalNumber} />
                  </>
                )}
                {pr.status === "failed" && pr.error?.code !== "BASE_CHANGED" && <RetryPullRequestButton pullRequestId={pr.id} />}
                {(pr.status === "open" || pr.status === "closed") && <SyncPullRequestButton pullRequestId={pr.id} />}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
