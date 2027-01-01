import { createHash } from "node:crypto";
import type { FileStore } from "@/domain/data/file-store";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore } from "@/domain/data/store";
import { buildScanReport, flagReviews, storeScanReport } from "@/domain/reports/build";
import { flagStatesCollection } from "@/domain/scans/artifacts";
import { SCAN_REPORT_VERSION, scanReportFileName } from "@/domain/reports/scan-report";
import { ServiceError } from "@/domain/organizations/errors";
import { authorize, notFound, type Actor } from "@/domain/services/access";
import { loadCoverageEntries } from "@/domain/scans/coverage-store";
import type { StoredCoverageEntry } from "@/domain/scans/coverage";

/**
 * The CSV report of a scan, generated on download from the persisted results
 * (no file storage needed). With the optional report cache
 * (REPORT_STORAGE=firebase) a stored copy is served after checking its hash,
 * and regenerated and stored again when findings changed or it is missing.
 */
export class ReportService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly files: FileStore | null = null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Files the scan skipped or couldn't analyse, with the reason for each (capped). */
  async coverageExceptions(actor: Actor, organizationId: string, scanId: string, limit = 500): Promise<{ entries: StoredCoverageEntry[]; total: number }> {
    await authorize(this.repos.members, organizationId, actor, "scans.read");
    if (!(await this.repos.scans.get(organizationId, scanId))) notFound("Scan");
    const all = (await loadCoverageEntries(this.store, organizationId, scanId))
      .flatMap((d) => d.data.entries)
      .filter((e) => e.status !== "analyzed")
      .sort((a, b) => (a.status === b.status ? a.path.localeCompare(b.path) : a.status === "failed" ? -1 : 1));
    return { entries: all.slice(0, limit), total: all.length };
  }

  async scanCsv(actor: Actor, organizationId: string, scanId: string): Promise<{ fileName: string; csv: string; rows: number; regenerated: boolean }> {
    await authorize(this.repos.members, organizationId, actor, "scans.read");
    const scan = (await this.repos.scans.get(organizationId, scanId)) ?? notFound("Scan");
    if (scan.data.status !== "completed" && scan.data.status !== "partially_completed") {
      throw new ServiceError("conflict", "The report is generated when the scan finishes.");
    }
    const fileName = scanReportFileName(scan.data.repositoryFullName, scanId);

    let csv: string | null = null;
    let rows = scan.data.report?.rows ?? 0;
    const stored = scan.data.report;
    // A stored file is served only if it states the scan's current status and nothing changed since.
    if (stored && this.files && stored.version === SCAN_REPORT_VERSION && stored.scanStatus === scan.data.status) {
      const changed = await this.repos.codeFindings.list(organizationId, { equals: { scanId }, sort: { field: "createdAt", direction: "desc" }, limit: 1000 });
      // Flag findings carry the flags' review status: a review after generation makes the file stale too.
      const flagKeys = (await this.store.query(flagStatesCollection(organizationId, scanId))).map((s) => s.data.flagKey);
      const reviews = await flagReviews(this.repos, organizationId, scanId, scan.data, flagKeys);
      const fresh =
        changed.items.every((f) => f.data.updatedAt.getTime() <= stored.generatedAt.getTime()) &&
        [...reviews.values()].every((r) => r.updatedAt.getTime() <= stored.generatedAt.getTime());
      if (fresh) {
        try {
          const bytes = await this.files.download(stored.path);
          if (createHash("sha256").update(bytes).digest("hex") === stored.sha256) csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes); // keep the BOM Excel needs
        } catch {
          csv = null; // missing or unreadable: regenerate below
        }
      }
    }

    let regenerated = false;
    if (csv === null) {
      const report = await buildScanReport(this.store, this.repos, organizationId, scanId, scan.data);
      csv = report.csv;
      rows = report.rows;
      regenerated = true;
      if (this.files) {
        try {
          const meta = await storeScanReport(this.files, organizationId, scanId, report, this.now(), scan.data.status);
          const batch = this.store.batch();
          batch.update(this.repos.scans.ref(organizationId, scanId), { report: meta, updatedAt: serverTimestamp() });
          await batch.commit();
        } catch {
          // Storage unavailable: the freshly built report is still returned.
        }
      }
    }

    const batch = this.store.batch();
    stageAuditLog(this.store, batch, {
      organizationId,
      action: "report.downloaded",
      actorUid: actor.uid,
      actorEmail: actor.email,
      target: { type: "scan", id: scanId },
      metadata: { format: "csv", rows, regenerated },
    });
    await batch.commit();
    return { fileName, csv, rows, regenerated };
  }
}
