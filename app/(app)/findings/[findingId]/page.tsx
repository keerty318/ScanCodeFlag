import { ArrowLeftIcon, InfoIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClassificationBadge, FindingStatusBadge, RiskBadge, ScoreMeter } from "@/components/findings/badges";
import { CodeReferences } from "@/components/findings/code-references";
import { AiExplanation, EvidenceList, EvidenceTimeline, ScoreBreakdown } from "@/components/findings/evidence";
import { FindingActions } from "@/components/findings/finding-actions";
import { FindingComments } from "@/components/findings/finding-comments";
import { PatchPanel } from "@/components/patches/patch-panel";
import { AccessDenied } from "@/components/shared/access-denied";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { buildEvidenceTimeline, potentialImpact } from "@/domain/dashboard/finding-insights";
import { isLegacyDemoRepository } from "@/domain/legacy/demo-records";
import { FINDING_STATUS_LABELS, recommendationFor } from "@/domain/models/finding";
import { RECOMMENDATION_DESCRIPTIONS } from "@/domain/analysis/recommendation";
import { SAFETY_BLOCKERS, type SafetyBlocker } from "@/domain/analysis/reasons";
import { uncertaintyFor } from "@/lib/findings/uncertainty";
import { HEALTH_DESCRIPTIONS, HEALTH_LABELS, RECOMMENDED_ACTION_LABELS, formatDetectionMethod, humanizeCode } from "@/lib/dashboard/labels";
import { toFindingDetail, type CommentView } from "@/lib/dashboard/views";
import { formatDate, formatRelative } from "@/lib/format";
import { pullRequestIdForPatch } from "@/domain/services/pull-request-service";
import { toPatchView } from "@/lib/patches/view";
import { toPullRequestView } from "@/lib/pull-requests/view";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Finding" };

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

export default async function FindingDetailPage({ params }: PageProps<"/findings/[findingId]">) {
  const { findingId } = await params;
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "findings.read")) return <AccessDenied permission="findings.read" />;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(findingId)) notFound();

  const orgId = workspace.active.organization.id;
  const services = getDomainServices();
  const snapshot = await services.repos.findings.get(orgId, findingId);
  if (!snapshot) notFound();
  const [repo, flag, comments, patches] = await Promise.all([
    services.repos.repositories.get(orgId, snapshot.data.repositoryId),
    services.repos.flags.get(orgId, snapshot.data.flagId),
    services.repos.comments.listForTarget(orgId, "finding", findingId, { limit: 100 }),
    services.repos.patches.listForFinding(orgId, findingId, { limit: 1 }),
  ]);
  // Findings of the removed demo mode's sample repository are never shown.
  if (repo && isLegacyDemoRepository(repo.data)) notFound();
  const latestPatch = patches.items[0] ? toPatchView(patches.items[0].id, patches.items[0].data, snapshot.data.scanId) : null;
  const prSnapshot = latestPatch ? await services.repos.pullRequests.get(orgId, pullRequestIdForPatch(latestPatch.id)) : null;
  const pullRequest = prSnapshot ? toPullRequestView(prSnapshot.id, prSnapshot.data) : null;
  const f = toFindingDetail(findingId, snapshot.data, repo?.data.fullName ?? snapshot.data.repositoryId);
  const now = new Date();
  const impact = potentialImpact(f);
  const timeline = buildEvidenceTimeline({
    ...f,
    flagFirstSeenAt: flag?.data.firstSeenAt.toISOString() ?? null,
    classificationLabel: (c) => HEALTH_LABELS[c],
  });
  const commentViews: CommentView[] = comments.items.map((c) => ({
    id: c.id,
    authorUid: c.data.authorUid,
    authorName: c.data.authorName,
    body: c.data.body,
    createdAt: c.data.createdAt.toISOString(),
  }));
  const action = RECOMMENDED_ACTION_LABELS[f.recommendedAction];
  const recommendation = recommendationFor(f.cleanupSafety);
  const uncertainty = uncertaintyFor(f);
  const lastUsage = f.usageSummary?.lastEvaluatedAt ?? f.lastUsageDate;

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/findings">
          <ArrowLeftIcon aria-hidden /> Findings
        </Link>
      </Button>


      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ClassificationBadge classification={f.classification} overridden={f.overridden} />
          <RiskBadge risk={f.risk} />
          <FindingStatusBadge status={f.status} />
          {f.status === "snoozed" && f.snoozedUntil && <span className="text-muted-foreground text-xs">until {formatDate(f.snoozedUntil)}</span>}
        </div>
        <h1 className="font-mono text-2xl font-semibold tracking-tight break-all">{f.key}</h1>
        <p className="text-muted-foreground text-sm">
          {f.repositoryName} · <span className="font-mono">{f.branch}</span>
          {flag && (
            <>
              {" · "}
              <Link href={`/flags/${f.flagId}`} className="underline-offset-4 hover:underline">
                View flag
              </Link>
            </>
          )}
        </p>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">
          <Card>
            <CardContent className="pt-6">
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
                <Fact label="Recommendation">
                  <Badge variant={recommendation === "CLEANUP" ? "default" : recommendation === "KEEP" ? "secondary" : "outline"}>{recommendation}</Badge>
                </Fact>
                <Fact label="Score">
                  <ScoreMeter score={f.score} />
                </Fact>
                <Fact label="Confidence">{Math.round(f.confidence * 100)}%</Fact>
                <Fact label="Classification">
                  {HEALTH_LABELS[f.classification]}
                  {f.overridden && <span className="text-muted-foreground block text-xs font-normal">Analysis: {HEALTH_LABELS[f.deterministicClassification]}</span>}
                </Fact>
                <Fact label="Risk">{f.risk.charAt(0).toUpperCase() + f.risk.slice(1)}</Fact>
                <Fact label="Repository">{f.repositoryName}</Fact>
                <Fact label="Branch">
                  <span className="font-mono">{f.branch}</span>
                </Fact>
                <Fact label="Last detected">{f.lastDetectedAt ? formatRelative(f.lastDetectedAt, now) : "Not in code"}</Fact>
                <Fact label="Last usage">{lastUsage ? formatRelative(lastUsage, now) : "No usage data"}</Fact>
                <Fact label="Evaluations">
                  {f.usageSummary ? `${f.usageSummary.evaluationCount.toLocaleString("en")} in ${f.usageSummary.windowDays} days` : "No usage data"}
                </Fact>
                <Fact label="Environments">{f.environments.length ? f.environments.join(", ") : "—"}</Fact>
                <Fact label="References">{f.referenceCount}</Fact>
                <Fact label="Detection">{f.detectionMethods.length ? f.detectionMethods.map(formatDetectionMethod).join(", ") : "—"}</Fact>
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Recommended action</CardTitle>
              <CardDescription>{HEALTH_DESCRIPTIONS[f.classification]}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-start gap-3">
                {f.automaticCleanupSafe ? (
                  <ShieldCheckIcon className="mt-0.5 size-5 shrink-0 text-emerald-600" aria-hidden />
                ) : (
                  <InfoIcon className="text-muted-foreground mt-0.5 size-5 shrink-0" aria-hidden />
                )}
                <div>
                  <p className="font-medium">{action.title}</p>
                  <p className="text-muted-foreground text-sm">{action.description}</p>
                  {f.requiresManualReview && <p className="mt-1 text-sm">A person must review this finding before any cleanup.</p>}
                </div>
              </div>
              <p className="text-sm">{RECOMMENDATION_DESCRIPTIONS[recommendation]}</p>
              {f.safetyBlockers.length > 0 && (
                <div className="space-y-1">
                  <p className="text-sm font-medium">Why a cleanup isn&apos;t proposed automatically</p>
                  <ul className="text-muted-foreground list-disc space-y-0.5 pl-5 text-sm">
                    {f.safetyBlockers.map((b) => (
                      <li key={b}>{SAFETY_BLOCKERS[b as SafetyBlocker] ?? humanizeCode(b)}</li>
                    ))}
                  </ul>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Uncertainty</CardTitle>
              <CardDescription>Confidence {uncertainty.confidencePercent}% · what the analysis couldn&apos;t establish</CardDescription>
            </CardHeader>
            <CardContent>
              {uncertainty.notes.length ? (
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {uncertainty.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground text-sm">All scoring signals were available for this finding.</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Potential impact</CardTitle>
              <CardDescription>What cleaning up this flag would change</CardDescription>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                {impact.map((line) => (
                  <li key={line} className="flex gap-2">
                    <TriangleAlertIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Deterministic explanation</CardTitle>
              <CardDescription>The source of truth for classification, score and safety checks</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <p className="text-sm whitespace-pre-line">{f.explanation}</p>
              {f.reasonCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" aria-label="Reason codes">
                  {f.reasonCodes.map((code) => (
                    <Badge key={code} variant="secondary" title={code}>
                      {humanizeCode(code)}
                    </Badge>
                  ))}
                </div>
              )}
              <ScoreBreakdown components={f.scoreBreakdown} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>AI explanation</CardTitle>
            </CardHeader>
            <CardContent>
              <AiExplanation summary={f.aiSummary} analysis={f.aiAnalysis} deterministic={f.deterministicClassification} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Source references</CardTitle>
              <CardDescription>
                {f.referenceCount} reference{f.referenceCount === 1 ? "" : "s"} on {f.branch}
                {f.languages.length ? ` · ${f.languages.join(", ")}` : ""}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <CodeReferences references={f.sourceReferences} total={f.referenceCount} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Cleanup patch</CardTitle>
              <CardDescription>A preview of the safe code change. Approving it does not change the repository.</CardDescription>
            </CardHeader>
            <CardContent>
              <PatchPanel
                findingId={f.id}
                candidateFiles={[...new Set(f.sourceReferences.map((r) => r.filePath))].sort()}
                patch={latestPatch}
                findingApproved={f.status === "approved"}
                pullRequest={pullRequest}
                repository={repo ? { fullName: repo.data.fullName, baseBranch: f.branch } : null}
              />
            </CardContent>
          </Card>

          {f.usageSummary && f.usageSummary.environments.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Usage by environment</CardTitle>
                <CardDescription>Last {f.usageSummary.windowDays} days of imported usage</CardDescription>
              </CardHeader>
              <CardContent>
                <table className="w-full text-sm">
                  <thead className="text-muted-foreground text-xs">
                    <tr>
                      <th scope="col" className="pb-2 text-left font-medium">
                        Environment
                      </th>
                      <th scope="col" className="pb-2 text-right font-medium">
                        Evaluations
                      </th>
                      <th scope="col" className="pb-2 text-right font-medium">
                        Served ON
                      </th>
                      <th scope="col" className="hidden pb-2 text-right font-medium sm:table-cell">
                        Last evaluated
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {f.usageSummary.environments.map((e) => (
                      <tr key={e.name}>
                        <td className="py-1.5 font-mono">{e.name}</td>
                        <td className="py-1.5 text-right tabular-nums">{e.evaluations.toLocaleString("en")}</td>
                        <td className="py-1.5 text-right tabular-nums">{e.evaluations ? `${Math.round((e.enabledEvaluations / e.evaluations) * 100)}%` : "—"}</td>
                        <td className="text-muted-foreground hidden py-1.5 text-right sm:table-cell">{e.lastEvaluatedAt ? formatRelative(e.lastEvaluatedAt, now) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>Evidence</CardTitle>
            </CardHeader>
            <CardContent>
              <EvidenceList items={f.evidenceItems} />
            </CardContent>
          </Card>
        </div>

        <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start" aria-label="Finding actions and history">
          <Card>
            <CardHeader>
              <CardTitle>Actions</CardTitle>
              <CardDescription>Status: {FINDING_STATUS_LABELS[f.status]}</CardDescription>
            </CardHeader>
            <CardContent>
              {f.statusReason && (
                <Alert className="mb-3">
                  <AlertTitle>Reason</AlertTitle>
                  <AlertDescription>{f.statusReason}</AlertDescription>
                </Alert>
              )}
              <FindingActions
                findingId={f.id}
                flagKey={f.key}
                status={f.status}
                classification={f.classification}
                deterministicClassification={f.deterministicClassification}
                overridden={f.overridden}
                impact={impact}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Evidence timeline</CardTitle>
            </CardHeader>
            <CardContent>
              <EvidenceTimeline events={timeline} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Comments</CardTitle>
            </CardHeader>
            <CardContent>
              <FindingComments findingId={f.id} comments={commentViews} />
            </CardContent>
          </Card>
        </aside>
      </div>
    </div>
  );
}
