import {
  ArrowLeftIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  ExternalLinkIcon,
  GitMergeIcon,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CleanupStatusBadge } from "@/components/cleanup/badges";
import { DiffViewer } from "@/components/patches/diff-viewer";
import { MergeIntoBranchButton } from "@/components/pull-requests/merge-into-branch-button";
import {
  DeclinePullRequestButton,
  SyncPullRequestButton,
} from "@/components/pull-requests/pull-request-actions";
import { AccessDenied } from "@/components/shared/access-denied";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cleanupStatusOf } from "@/domain/cleanup/status";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { ServiceError } from "@/domain/organizations/errors";
import type { MergeReadinessView } from "@/domain/services/pull-request-service";
import { CLEANUP_STATUS_LABELS } from "@/lib/cleanup/view";
import { formatDate } from "@/lib/format";
import { commitUrl, safeExternalUrl, toUnifiedDiff } from "@/lib/pull-requests/view";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Pull request" };

const CHECK_ICON = {
  passed: CircleCheckIcon,
  failed: CircleXIcon,
  pending: CircleDashedIcon,
  skipped: CircleDashedIcon,
} as const;

export default async function PullRequestDetailPage({
  params,
}: PageProps<"/pull-requests/[pullRequestId]">) {
  const { pullRequestId } = await params;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "findings.read"))
    return <AccessDenied permission="findings.read" />;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(pullRequestId)) notFound();
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const pr = await services.repos.pullRequests.get(orgId, pullRequestId);
  if (!pr) notFound();
  const repository = await services.repos.repositories.get(orgId, pr.data.repositoryId);
  if (repository && isLegacyDemoRepository(repository.data)) notFound();
  const patch = await services.repos.patches.get(orgId, pr.data.patchId);
  const p = pr.data;

  // GitHub's current state, read now (never from the browser). Shown as an error when GitHub can't be reached.
  let live: MergeReadinessView | null = null;
  let liveError: string | null = null;
  if (p.externalNumber && (p.status === "open" || p.status === "merged")) {
    try {
      live = await services.pullRequests.readiness(toActor(workspace.user), orgId, pr.id);
    } catch (error) {
      liveError =
        error instanceof ServiceError
          ? error.message
          : "GitHub couldn't be reached. Try again shortly.";
    }
  }
  const status = cleanupStatusOf(patch?.data ?? { status: "approved" }, {
    ...p,
    mergeableState: live?.mergeableState ?? p.mergeableState,
    checks: live?.checks ?? p.checks,
    mergeError:
      live && !live.ready && live.remoteState === "open"
        ? (live.blockers[0] ?? p.mergeError)
        : p.mergeError,
  });
  const prUrl = safeExternalUrl(p.externalUrl);
  const mergeCommitLink = commitUrl(p.externalUrl, p.mergeCommitSha);
  const checks = live?.checks ?? p.checks;
  const files = live?.files.length
    ? live.files
    : p.committedFiles.map((f) => ({ ...f, patch: null }));
  const added = live?.files.length ? live.additions : p.linesAdded;
  const deleted = live?.files.length ? live.deletions : p.linesDeleted;
  const awaitingGitHubMerge = p.status === "open" && live?.remoteState === "merged";

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/pull-requests">
          <ArrowLeftIcon aria-hidden /> Pull requests
        </Link>
      </Button>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">
            {p.title}
            {p.externalNumber ? (
              <span className="text-muted-foreground font-normal"> #{p.externalNumber}</span>
            ) : null}
          </h1>
          <CleanupStatusBadge status={status} />
        </div>
        <p className="text-muted-foreground text-sm">
          <span className="font-mono">{p.repositoryFullName}</span> ·{" "}
          <span className="font-mono">{p.headBranch}</span> →{" "}
          <span className="font-mono">{p.baseBranch}</span>
          {prUrl && (
            <>
              {" · "}
              <a
                href={prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
              >
                Open on GitHub <ExternalLinkIcon className="size-3" aria-hidden />
              </a>
            </>
          )}
        </p>
      </div>

      {p.status === "merged" && (
        <Alert>
          <GitMergeIcon aria-hidden />
          <AlertTitle>
            Merged into {p.baseBranch}
            {p.mergeCommitSha ? ` as ${p.mergeCommitSha.slice(0, 7)}` : ""}
          </AlertTitle>
          <AlertDescription>
            <p>
              GitHub confirmed the merge{p.mergedAt ? ` on ${formatDate(p.mergedAt)}` : ""}
              {p.mergedBy ? " (merged from ScanCodeFlag)" : " (merged on GitHub)"}.
              {p.linesDeleted !== null
                ? ` ${p.committedFiles.length} file(s), +${p.linesAdded ?? 0} / -${p.linesDeleted} line(s).`
                : ""}
            </p>
            <p className="flex flex-wrap gap-x-4">
              {mergeCommitLink && (
                <a
                  href={mergeCommitLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-4"
                >
                  View merge commit on GitHub
                </a>
              )}
              {p.scanId && (
                <Link href={`/scans/${p.scanId}`} className="underline underline-offset-4">
                  Scan report (updated removal statuses)
                </Link>
              )}
            </p>
          </AlertDescription>
        </Alert>
      )}
      {awaitingGitHubMerge && (
        <Alert>
          <GitMergeIcon aria-hidden />
          <AlertDescription>
            GitHub reports this pull request as merged. Use Refresh to record it.
          </AlertDescription>
        </Alert>
      )}
      {liveError && (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden />
          <AlertDescription>
            Couldn&apos;t read the pull request from GitHub: {liveError}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Changed files</CardTitle>
              <CardDescription>
                {deleted !== null && deleted !== undefined
                  ? `${files.length} file(s), +${added ?? 0} / -${deleted} line(s), as GitHub computes the committed diff.`
                  : "Line counts aren't available for this pull request."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {files.length > 0 && (
                <ul className="space-y-1 text-sm">
                  {files.map((f) => (
                    <li
                      key={f.path}
                      className="flex flex-wrap items-baseline justify-between gap-2"
                    >
                      <code className="break-all text-xs">{f.path}</code>
                      <span className="text-muted-foreground text-xs tabular-nums">
                        {f.status === "removed" ? "deleted" : f.status} ·{" "}
                        <span className="text-emerald-700 dark:text-emerald-400">
                          +{f.additions}
                        </span>{" "}
                        <span className="text-red-700 dark:text-red-400">-{f.deletions}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {live && live.files.some((f) => f.patch) && (
                <DiffViewer diff={toUnifiedDiff(live.files)} />
              )}
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Commits</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="space-y-2 text-sm">
                <div>
                  <dt className="text-muted-foreground">Analysed commit ({p.baseBranch})</dt>
                  <dd className="font-mono">
                    {(p.baseCommitSha ?? patch?.data.baseCommitSha)?.slice(0, 12) ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Cleanup commit ({p.headBranch})</dt>
                  <dd className="font-mono">{p.headCommitSha?.slice(0, 12) ?? "—"}</dd>
                </div>
                {live?.targetHead && (
                  <div>
                    <dt className="text-muted-foreground">{p.baseBranch} now</dt>
                    <dd className="font-mono">{live.targetHead.slice(0, 12)}</dd>
                  </div>
                )}
                {p.scanId && (
                  <div>
                    <dt className="text-muted-foreground">Scan</dt>
                    <dd>
                      <Link
                        href={`/scans/${p.scanId}`}
                        className="font-mono underline-offset-4 hover:underline"
                      >
                        {p.scanId}
                      </Link>
                    </dd>
                  </div>
                )}
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Checks</CardTitle>
              <CardDescription>
                CI results GitHub reported for the head commit. ScanCodeFlag doesn&apos;t run the
                project&apos;s tests, linters, type checks or builds itself.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {!checks || checks.state === "none" ? (
                <p>No CI checks ran for this pull request.</p>
              ) : (
                <>
                  <p>
                    {checks.passed} passed, {checks.failed} failed, {checks.pending} running (of{" "}
                    {checks.total}).
                  </p>
                  <ul className="space-y-1">
                    {checks.runs.map((r) => {
                      const Icon = CHECK_ICON[r.status];
                      return (
                        <li key={r.name} className="flex items-center gap-2">
                          <Icon
                            className={
                              r.status === "failed"
                                ? "text-destructive size-4"
                                : r.status === "passed"
                                  ? "size-4 text-emerald-600"
                                  : "text-muted-foreground size-4"
                            }
                            aria-hidden
                          />
                          <span className="break-all">{r.name}</span>
                          <span className="text-muted-foreground text-xs">{r.status}</span>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
              {patch && patch.data.validation.checks.length > 0 && (
                <p className="text-muted-foreground text-xs">
                  ScanCodeFlag&apos;s own checks on the proposal:{" "}
                  {patch.data.validation.checks.filter((c) => c.passed).length} of{" "}
                  {patch.data.validation.checks.length} passed (syntax of the changed files).
                </p>
              )}
            </CardContent>
          </Card>

          {p.status === "open" && (
            <Card>
              <CardHeader>
                <CardTitle>Merge</CardTitle>
                <CardDescription>
                  Mergeability on GitHub:{" "}
                  <span className="font-mono">
                    {live?.mergeableState ?? p.mergeableState ?? "unknown"}
                  </span>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {live && live.blockers.length > 0 && (
                  <div role="status">
                    <p className="font-medium">Merge blocked</p>
                    <ul className="text-destructive list-disc pl-5">
                      {live.blockers.map((b) => (
                        <li key={b.code}>{b.message}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {live && live.ready && (
                  <p className="text-emerald-700 dark:text-emerald-400">
                    Ready to merge: GitHub reports no conflicts and the merge policy is satisfied.
                  </p>
                )}
                {p.mergeError && !live?.blockers.length && (
                  <p className="text-destructive">Last attempt: {p.mergeError.message}</p>
                )}
                <p className="text-muted-foreground">
                  Merging updates {p.baseBranch} in the actual GitHub repository.
                </p>
                {p.kind === "code" && p.decision !== "declined" && live && (
                  <MergeIntoBranchButton
                    pullRequestId={pr.id}
                    externalNumber={p.externalNumber}
                    repositoryFullName={p.repositoryFullName}
                    baseBranch={p.baseBranch}
                    headCommitSha={p.headCommitSha}
                    ready={live.ready}
                    requiresNoChecksAck={live.requiresNoChecksAck}
                    method={live.method}
                    allowedMethods={live.allowedMethods}
                  />
                )}
                <div className="flex flex-wrap gap-2">
                  <SyncPullRequestButton pullRequestId={pr.id} />
                  {p.decision !== "declined" && (
                    <DeclinePullRequestButton
                      pullRequestId={pr.id}
                      externalNumber={p.externalNumber}
                    />
                  )}
                </div>
              </CardContent>
            </Card>
          )}
          <p className="text-muted-foreground text-xs">Status: {CLEANUP_STATUS_LABELS[status]}.</p>
        </div>
      </div>
    </div>
  );
}
