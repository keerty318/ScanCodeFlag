import { ArrowLeftIcon, CircleAlertIcon, CircleCheckIcon, CircleXIcon, ExternalLinkIcon, FileCodeIcon, MinusCircleIcon, SparklesIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AiExplanation, DeletionRiskBadge } from "@/components/cleanup/ai-explanation";
import { ActionabilityBadge, CleanupStatusBadge, CodeFindingStatusBadge, EvidenceBadge } from "@/components/cleanup/badges";
import { AcceptCleanupButton, ExplainButton, LeaveOutItemButton, PreviewDeletionButton, RefreshPullRequestButton, RejectCleanupButton, ReopenButton } from "@/components/cleanup/cleanup-actions";
import { HighlightedSnippet } from "@/components/findings/code-references";
import { DiffViewer } from "@/components/patches/diff-viewer";
import { AccessDenied } from "@/components/shared/access-denied";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { pullRequestIdForPatch } from "@/domain/services/pull-request-service";
import { toCodeFindingView, toProposalView } from "@/lib/cleanup/view";
import { formatDate } from "@/lib/format";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Code cleanup finding" };

export default async function CodeFindingPage({ params, searchParams }: PageProps<"/cleanup/[codeFindingId]">) {
  const { codeFindingId } = await params;
  const { proposal: proposalParam } = await searchParams;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "findings.read")) return <AccessDenied permission="findings.read" />;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(codeFindingId)) notFound();
  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const snapshot = await services.repos.codeFindings.get(orgId, codeFindingId);
  if (!snapshot) notFound();
  const repo = await services.repos.repositories.get(orgId, snapshot.data.repositoryId);
  if (repo && isLegacyDemoRepository(repo.data)) notFound();
  const f = toCodeFindingView(snapshot.id, snapshot.data);

  const proposals = await services.repos.patches.listForCodeFinding(orgId, codeFindingId, { limit: 10 });
  const chosen =
    proposals.items.find((p) => typeof proposalParam === "string" && p.id === proposalParam) ??
    proposals.items.find((p) => p.data.status !== "superseded") ??
    null;
  const prSnap = chosen ? await services.repos.pullRequests.get(orgId, pullRequestIdForPatch(chosen.id)) : null;
  const proposal = chosen ? toProposalView(chosen.id, chosen.data, prSnap ? { id: prSnap.id, data: prSnap.data } : null) : null;
  const aiStatus = await services.codeCleanup.aiStatus(orgId);
  // Every item of the proposal, with its evidence and AI explanation, shown before anyone accepts or rejects.
  const items = proposal
    ? [...(await services.repos.codeFindings.getMany(orgId, proposal.codeFindingIds)).values()].map((s) => toCodeFindingView(s.id, s.data))
    : [];
  const explained = items.filter((i) => i.aiSummary?.status === "succeeded").length;

  const canAccept = proposal && proposal.patchStatus === "ready" && !proposal.pullRequest;
  const canReject = proposal && ["proposed", "needs_review", "blocked", "stale", "pr_open", "ready_to_merge", "merge_blocked", "failed", "closed"].includes(proposal.status);
  const prIsOpen = proposal ? ["pr_open", "ready_to_merge", "merge_blocked"].includes(proposal.status) : false;

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/cleanup">
          <ArrowLeftIcon aria-hidden /> Code Cleanup
        </Link>
      </Button>

      <header className="space-y-3">
        <h1 className="text-2xl font-semibold tracking-tight">
          {f.kindLabel}
          {f.symbol && <span className="font-mono">: {f.symbol}</span>}
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          <CodeFindingStatusBadge status={f.status} resolution={f.resolution} />
          <EvidenceBadge evidence={f.evidence} confidence={f.confidence} />
          <ActionabilityBadge actionable={f.actionable} />
          <DeletionRiskBadge risk={f.deletionRisk} />
        </div>
        <dl className="text-muted-foreground grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          <div>
            <dt className="inline">Repository: </dt>
            <dd className="inline text-foreground">{f.repositoryFullName}</dd>
          </div>
          <div>
            <dt className="inline">Branch / commit: </dt>
            <dd className="inline font-mono text-foreground">
              {f.branch} @ {f.commitSha?.slice(0, 12) ?? "unknown"}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="inline">Location: </dt>
            <dd className="inline font-mono text-foreground">
              {f.filePath}:{f.startLine}
              {f.endLine > f.startLine ? `–${f.endLine}` : ""}
            </dd>
          </div>
          <div>
            <dt className="inline">Usage: </dt>
            <dd className="inline text-foreground">
              {f.isUsed === false ? "Not used (strong static evidence)" : "Undetermined: no recognized use, but one can't be ruled out"}
            </dd>
          </div>
          <div>
            <dt className="inline">Recognized uses found: </dt>
            <dd className="inline text-foreground tabular-nums">{f.referenceCount ?? "not applicable"}</dd>
          </div>
          <div>
            <dt className="inline">Found by scan: </dt>
            <dd className="inline">
              <Link href={`/scans/${f.scanId}`} className="font-mono underline underline-offset-4">
                {f.scanId.slice(0, 20)}
              </Link>
            </dd>
          </div>
        </dl>
      </header>

      {f.status === "rejected" && (
        <Alert>
          <MinusCircleIcon aria-hidden />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            Rejected{f.rejectionReason ? `: ${f.rejectionReason}` : ""}. The code was never changed in the repository.
            <ReopenButton codeFindingId={f.id} />
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Why it looks unused</CardTitle>
            <CardDescription>Evidence from static analysis of the scanned commit.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <ul className="list-disc space-y-1 pl-5">
              {f.reasons.map((r) => (
                <li key={r.code}>{r.message}</li>
              ))}
            </ul>
            {!f.actionable && f.reviewOnlyReason && (
              <Alert>
                <CircleAlertIcon aria-hidden />
                <AlertDescription>{f.reviewOnlyReason}</AlertDescription>
              </Alert>
            )}
            {f.checked.length > 0 && (
              <div>
                <p className="font-medium">What the analysis checked</p>
                <ul className="text-muted-foreground list-disc pl-5">
                  {f.checked.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-muted-foreground text-xs">
              “No references found” isn&apos;t proof: code loaded dynamically, by reflection, by framework conventions, from generated code or configuration, or
              from outside this repository can&apos;t be seen. Missing usage logs never count as zero usage.
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>What could break</CardTitle>
            <CardDescription>Static analysis can&apos;t see everything; check these before accepting.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {f.risks.length ? (
              <ul className="list-disc space-y-1 pl-5">
                {f.risks.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">No specific risks were identified.</p>
            )}
            {f.related.length > 0 && (
              <div>
                <p className="font-medium">Related evidence</p>
                <ul className="list-disc pl-5 font-mono text-xs">
                  {f.related.map((r) => (
                    <li key={`${r.path}:${r.line}`}>
                      {r.path}
                      {r.line ? `:${r.line}` : ""} <span className="text-muted-foreground font-sans">({r.note})</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2">
              <SparklesIcon className="size-4" aria-hidden /> AI explanation
            </CardTitle>
            <CardDescription>Advisory only: it can&apos;t change the finding, its confidence or what is deleted.</CardDescription>
          </div>
          <ExplainButton codeFindingId={f.id} hasSummary={f.aiSummary?.status === "succeeded"} />
        </CardHeader>
        <CardContent className="text-sm">
          <AiExplanation summary={f.aiSummary} aiStatus={aiStatus} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileCodeIcon className="size-4" aria-hidden /> Code at the scanned commit
          </CardTitle>
          <CardDescription>
            {f.filePath}, from line {f.startLine}
            {f.kind === "unused_file" ? " (first lines of the file)" : ""}. Credential-like values are masked.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {f.snippet ? (
            <HighlightedSnippet code={f.snippet} language={f.language} path={f.filePath} />
          ) : (
            <p className="text-muted-foreground text-sm">No snippet stored.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-2">
          <CardTitle>Proposed cleanup</CardTitle>
          <CardDescription>
            The preview is built from the scanned commit, in ScanCodeFlag only. The repository is untouched until you accept, and the base branch is never pushed
            to directly.
          </CardDescription>
          {proposal && (
            <div className="flex flex-wrap items-center gap-2">
              <CleanupStatusBadge status={proposal.status} />
              <span className="text-muted-foreground text-xs">
                {proposal.title} · generated {formatDate(proposal.createdAt)} from <span className="font-mono">{proposal.baseCommitSha?.slice(0, 12)}</span>
              </span>
            </div>
          )}
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {!proposal &&
            (f.actionable && f.status === "open" ? (
              <div className="flex flex-wrap items-center gap-3">
                <PreviewDeletionButton codeFindingIds={[f.id]} />
                <span className="text-muted-foreground">Shows exactly which lines would be deleted. Nothing is changed on GitHub.</span>
              </div>
            ) : (
              <p className="text-muted-foreground">
                {!f.actionable ? "Review only: no automatic deletion is offered for this finding. Change the code yourself if you agree it's unused." : `This finding is ${f.status}.`}
              </p>
            ))}

          {proposal && (
            <>
              {proposal.status === "stale" && (
                <Alert>
                  <CircleAlertIcon aria-hidden />
                  <AlertDescription>
                    The branch moved after this proposal was generated, so it can&apos;t be applied. Rescan the repository and review the new proposal.{" "}
                    <Link href="/scans" className="underline underline-offset-4">
                      Go to scans
                    </Link>
                  </AlertDescription>
                </Alert>
              )}
              {proposal.status === "rejected" && <p className="text-muted-foreground">Rejected{proposal.rejectionReason ? `: ${proposal.rejectionReason}` : ""}. The proposal was discarded; the repository was not changed.</p>}
              {proposal.blockers.length > 0 && (
                <Alert variant="destructive">
                  <CircleXIcon aria-hidden />
                  <AlertDescription>
                    <p className="font-medium">Nothing can be accepted:</p>
                    <ul className="list-disc pl-5">
                      {proposal.blockers.map((b) => (
                        <li key={`${b.code}:${b.message}`}>{b.message}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {items.length > 0 && proposal.status !== "rejected" && (
                <div className="space-y-3">
                  <p className="font-medium">Items in this proposal ({items.length})</p>
                  <ul className="space-y-3">
                    {items.map((i) => (
                      <li key={i.id} className="space-y-2 rounded-lg border p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {i.kindLabel}
                            {i.symbol ? <span className="font-mono">: {i.symbol}</span> : null}
                          </span>
                          <span className="text-muted-foreground font-mono text-xs">
                            {i.filePath}:{i.startLine}
                            {i.endLine > i.startLine ? `–${i.endLine}` : ""}
                          </span>
                          <EvidenceBadge evidence={i.evidence} confidence={i.confidence} />
                          <DeletionRiskBadge risk={i.deletionRisk} />
                          {items.length > 1 && (proposal.patchStatus === "ready" || proposal.patchStatus === "blocked") && !proposal.pullRequest && <LeaveOutItemButton patchId={proposal.id} codeFindingId={i.id} label={i.symbol ?? i.filePath} />}
                        </div>
                        <ul className="text-muted-foreground list-disc pl-5 text-xs">
                          {i.reasons.map((r) => (
                            <li key={r.code}>{r.message}</li>
                          ))}
                        </ul>
                        <AiExplanation summary={i.aiSummary} aiStatus={aiStatus} compact={items.length > 1} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {proposal.deletions.length > 0 && (
                <div>
                  <p className="mb-1 font-medium">What will be deleted</p>
                  <ul className="list-disc space-y-1 pl-5">
                    {proposal.deletions.map((d) => (
                      <li key={`${d.findingId}:${d.path}:${d.startLine}`}>
                        <span className="font-mono text-xs">
                          {d.path}:{d.startLine}
                          {d.endLine > d.startLine ? `–${d.endLine}` : ""}
                        </span>{" "}
                        {d.description}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {proposal.warnings.length > 0 && (
                <ul className="text-muted-foreground list-disc pl-5 text-xs">
                  {proposal.warnings.map((w) => (
                    <li key={w.message}>{w.message}</li>
                  ))}
                </ul>
              )}

              <div>
                <p className="mb-1 font-medium">Checks</p>
                <ul className="space-y-1">
                  {proposal.checks.map((c, i) => (
                    <li key={`${c.code}:${c.path}:${i}`} className="flex items-start gap-2">
                      {c.passed ? <CircleCheckIcon className="mt-0.5 size-4 text-emerald-600" aria-label="Passed" /> : <CircleXIcon className="text-destructive mt-0.5 size-4" aria-label="Failed" />}
                      <span>
                        {c.message} {c.path && <span className="text-muted-foreground font-mono text-xs">({c.path})</span>}
                      </span>
                    </li>
                  ))}
                  {proposal.skippedChecks.map((s) => (
                    <li key={s.code} className="text-muted-foreground flex items-start gap-2">
                      <MinusCircleIcon className="mt-0.5 size-4" aria-label="Not run" />
                      <span>Not run: {s.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {proposal.diff ? (
                <div>
                  <p className="mb-1 font-medium">Before / after</p>
                  <DiffViewer diff={proposal.diff} truncated={proposal.diffTruncated} />
                </div>
              ) : (
                proposal.status !== "rejected" && <p className="text-muted-foreground">No diff: nothing would change.</p>
              )}

              {proposal.pullRequest && (
                <div className="space-y-2 rounded-lg border p-3">
                  <p className="font-medium">Pull request</p>
                  {proposal.pullRequest.url ? (
                    <a href={proposal.pullRequest.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
                      #{proposal.pullRequest.number} on GitHub <ExternalLinkIcon className="size-3.5" aria-hidden />
                    </a>
                  ) : (
                    <p className="text-muted-foreground">Not opened{proposal.pullRequest.error ? `: ${proposal.pullRequest.error.message}` : "."}</p>
                  )}
                  <p className="text-muted-foreground text-xs">
                    Branch <span className="font-mono">{proposal.pullRequest.headBranch}</span>
                    {proposal.pullRequest.headCommitSha ? ` · commit ${proposal.pullRequest.headCommitSha.slice(0, 7)}` : ""}
                    {proposal.pullRequest.mergeCommitSha ? ` · merged into ${proposal.pullRequest.baseBranch} as ${proposal.pullRequest.mergeCommitSha.slice(0, 7)}` : ""}
                  </p>
                  {proposal.pullRequest.linesDeleted !== null && (
                    <p className="text-muted-foreground text-xs">
                      Committed: {proposal.pullRequest.filesCommitted} file(s), +{proposal.pullRequest.linesAdded ?? 0} / -{proposal.pullRequest.linesDeleted} line(s) (from GitHub&apos;s diff)
                    </p>
                  )}
                  {proposal.pullRequest.checks && (
                    <p className="text-xs">
                      CI on GitHub:{" "}
                      {proposal.pullRequest.checks.state === "none"
                        ? "no checks reported for this commit"
                        : `${proposal.pullRequest.checks.passed} passed, ${proposal.pullRequest.checks.failed} failed, ${proposal.pullRequest.checks.pending} running`}
                    </p>
                  )}
                  {(prIsOpen || proposal.status === "merged") && (
                    <Link href={`/pull-requests/${proposal.pullRequest.id}`} className="text-sm font-medium underline underline-offset-4">
                      {prIsOpen ? `Review checks and merge into ${proposal.pullRequest.baseBranch}` : "View the merged pull request"}
                    </Link>
                  )}
                  {(proposal.pullRequest.status === "open" || proposal.pullRequest.status === "closed") && <RefreshPullRequestButton pullRequestId={proposal.pullRequest.id} />}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {canAccept && (
                  <AcceptCleanupButton
                    patchId={proposal.id}
                    summary={`${proposal.deletions.length} deletion(s) in ${proposal.files.length} file(s): ${proposal.title}. AI explanations: ${explained} of ${items.length} item(s)${explained < items.length ? " (the others are unavailable; see above)" : ""}. AI is advisory: the deletion is based on the static-analysis evidence and your review.`}
                    baseBranch={proposal.branch}
                    baseCommitSha={proposal.baseCommitSha}
                    repositoryFullName={f.repositoryFullName}
                  />
                )}
                {proposal.status === "failed" && proposal.pullRequest?.error?.code !== "BASE_CHANGED" && (
                  <AcceptCleanupButton patchId={proposal.id} summary="Retry creating the pull request for this accepted cleanup." baseBranch={proposal.branch} baseCommitSha={proposal.baseCommitSha} repositoryFullName={f.repositoryFullName} />
                )}
                {canReject && <RejectCleanupButton patchId={proposal.id} hasOpenPullRequest={prIsOpen} />}
                {f.actionable && f.status === "open" && ["stale", "rejected", "superseded", "blocked", "closed"].includes(proposal.status) && <PreviewDeletionButton codeFindingIds={[f.id]} label="Preview again" />}
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
