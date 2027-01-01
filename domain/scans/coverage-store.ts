import { serverTimestamp, writeInBatches, docRef, type DataStore } from "@/domain/data/store";
import type { DetectionEngine } from "@/domain/detection/engine";
import { COVERAGE_ENTRIES_PER_CHUNK, fileCoverageCollection } from "@/domain/scans/artifacts";
import { classifyListed, summarizeCoverage, type CoverageEntry, type CoverageSummary } from "@/domain/scans/coverage";

/** Persists coverage chunks; idempotent per chunk id, so retried stages don't double count. */

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += COVERAGE_ENTRIES_PER_CHUNK) out.push(items.slice(i, i + COVERAGE_ENTRIES_PER_CHUNK));
  return out.length ? out : [[]];
}

/** Files the scan won't read (secrets, binaries, dependencies, unsupported…), with the reason. */
export async function recordListingCoverage(
  store: DataStore,
  organizationId: string,
  scanId: string,
  listed: readonly { path: string; size: number | null }[],
  engine: DetectionEngine,
  listingTruncated: boolean,
) {
  const skipped: CoverageEntry[] = [];
  for (const f of listed) {
    const c = classifyListed(f.path, f.size, engine);
    if (c.status === "skipped") skipped.push({ path: f.path.slice(0, 500), language: c.language.slice(0, 20), status: "skipped", reason: c.reason });
  }
  await writeInBatches(store, chunks(skipped).map((entries, index) => ({ entries, index })), (b, c) => {
    b.set(docRef(fileCoverageCollection(organizationId, scanId), `listing-${c.index}`), {
      organizationId,
      scanId,
      kind: "listing",
      index: c.index,
      entries: c.entries,
      discovered: c.index === 0 ? listed.length : null,
      listingTruncated,
      updatedAt: serverTimestamp(),
    } as never);
  });
}

/** Files of one detection batch: analyzed, or failed with the reason. */
export async function recordBatchCoverage(store: DataStore, organizationId: string, scanId: string, cursor: number, entries: readonly CoverageEntry[]) {
  await writeInBatches(store, chunks(entries).map((e, i) => ({ entries: e, index: i })), (b, c) => {
    b.set(docRef(fileCoverageCollection(organizationId, scanId), `batch-${cursor}-${c.index}`), {
      organizationId,
      scanId,
      kind: "batch",
      index: cursor + c.index,
      entries: c.entries.map((e) => ({ ...e, path: e.path.slice(0, 500), language: e.language.slice(0, 20) })),
      discovered: null,
      listingTruncated: false,
      updatedAt: serverTimestamp(),
    } as never);
  });
}

export async function loadCoverageEntries(store: DataStore, organizationId: string, scanId: string) {
  return store.query(fileCoverageCollection(organizationId, scanId));
}

export async function loadCoverageSummary(store: DataStore, organizationId: string, scanId: string): Promise<CoverageSummary> {
  const docs = await loadCoverageEntries(store, organizationId, scanId);
  const listing = docs.find((d) => d.data.kind === "listing" && d.data.discovered !== null);
  return summarizeCoverage(
    docs.flatMap((d) => d.data.entries),
    listing?.data.discovered ?? 0,
    docs.some((d) => d.data.listingTruncated),
  );
}
