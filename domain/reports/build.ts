import { createHash } from "node:crypto";
import { analyzeRepository } from "@/domain/code-analysis/cross-file";
import type { FileStore } from "@/domain/data/file-store";
import type { Repositories } from "@/domain/data/repositories";
import type { DataStore } from "@/domain/data/store";
import type { Scan } from "@/domain/models/scan";
import { FINDING_TYPES } from "@/domain/models/finding";
import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { SCAN_REPORT_VERSION, scanReportCsv, scanReportPath } from "@/domain/reports/scan-report";
import { codeFilesCollection, codePathsCollection, flagStatesCollection } from "@/domain/scans/artifacts";

// Same id rule as PullRequestService (kept local to avoid importing the service into reports).
const pullRequestIdForPatch = (patchId: string) => `pr-${patchId}`.slice(0, 128);

/**
 * Builds the scan report from what the scan persisted: flag states, code
 * findings, the referenced items the analyzers resolved (re-derived from the
 * scan's stored per-file summaries) and each finding's cleanup records.
 */
export async function buildScanReport(store: DataStore, repos: Repositories, organizationId: string, scanId: string, scan: Scan) {
  const [flagStates, codeFindings, files, chunks, patches] = await Promise.all([
    store.query(flagStatesCollection(organizationId, scanId)),
    repos.codeFindings.listAll(organizationId, { equals: { scanId }, sort: { field: "confidence", direction: "desc" } }, 5000),
    store.query(codeFilesCollection(organizationId, scanId)),
    store.query(codePathsCollection(organizationId, scanId)),
    store.query(repos.patches.collection(organizationId), {
      where: [
        { field: "findingScanId", op: "==", value: scanId },
        { field: "kind", op: "==", value: "code" },
      ],
    }),
  ]);
  const summaries = files.map((f) => f.data.summary);
  const allPaths = chunks.sort((a, b) => a.data.index - b.data.index).flatMap((c) => c.data.paths);
  const analysis = summaries.length
    ? analyzeRepository({ summaries, allPaths: allPaths.length ? allPaths : summaries.map((s) => s.path), listingTruncated: chunks.some((c) => c.data.truncated) })
    : null;

  // Latest active proposal per finding, with its pull request.
  const cleanup = new Map<string, { patchStatus: string; prStatus: string | null; committed: boolean }>();
  const active = patches.filter((p) => p.data.status !== "superseded").sort((a, b) => b.data.createdAt.getTime() - a.data.createdAt.getTime());
  const prs = await repos.pullRequests.getMany(organizationId, active.map((p) => pullRequestIdForPatch(p.id)));
  for (const p of active) {
    const pr = prs.get(pullRequestIdForPatch(p.id));
    for (const id of p.data.codeFindingIds) {
      if (cleanup.has(id)) continue;
      cleanup.set(id, { patchStatus: p.data.status, prStatus: pr?.data.status ?? null, committed: !!pr?.data.headCommitSha });
    }
  }

  const reviews = await flagReviews(repos, organizationId, scanId, scan, flagStates.map((s) => s.data.flagKey));
  const flagReviewStatuses = new Map([...reviews].map(([k, v]) => [k, v.status]));
  return scanReportCsv({ organizationId, scanId, scan, flagStates, codeFindings: codeFindings.items, referenced: analysis?.referenced ?? [], cleanup, flagReviews: flagReviewStatuses });
}

/**
 * Review status of each flag's finding in this repository and branch. Finding
 * ids are deterministic per type, so every possible id is read directly (no
 * query): the one from this scan wins, otherwise the most recently updated.
 */
export async function flagReviews(
  repos: Repositories,
  organizationId: string,
  scanId: string,
  scan: Pick<Scan, "repositoryId" | "branch">,
  flagKeys: readonly string[],
): Promise<Map<string, { status: string; updatedAt: Date }>> {
  const candidates = flagKeys.flatMap((flagKey) => FINDING_TYPES.map((type) => ({ flagKey, id: findingIdFor(type, flagIdForKey(flagKey), scan.repositoryId, scan.branch) })));
  const found = await repos.findings.getMany(organizationId, candidates.map((c) => c.id));
  const best = new Map<string, { status: string; thisScan: boolean; updatedAt: number }>();
  for (const c of candidates) {
    const f = found.get(c.id);
    if (!f) continue;
    const entry = { status: f.data.status, thisScan: f.data.scanId === scanId, updatedAt: f.data.updatedAt.getTime() };
    const prev = best.get(c.flagKey);
    if (!prev || (entry.thisScan && !prev.thisScan) || (entry.thisScan === prev.thisScan && entry.updatedAt > prev.updatedAt)) best.set(c.flagKey, entry);
  }
  return new Map([...best].map(([k, v]) => [k, { status: v.status, updatedAt: new Date(v.updatedAt) }]));
}

/** Uploads the CSV and returns the metadata recorded on the scan. */
export async function storeScanReport(
  files: FileStore,
  organizationId: string,
  scanId: string,
  report: { csv: string; rows: number },
  now: Date,
  /** The scan status the report states (a later change makes the stored file stale). */
  scanStatus: Scan["status"],
): Promise<NonNullable<Scan["report"]>> {
  const bytes = new TextEncoder().encode(report.csv);
  const path = scanReportPath(organizationId, scanId);
  await files.upload(path, bytes, "text/csv");
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), rows: report.rows, bytes: bytes.length, version: SCAN_REPORT_VERSION, scanStatus, generatedAt: now };
}
