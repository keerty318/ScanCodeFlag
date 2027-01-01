import { usageAggregatesCollection } from "@/domain/data/collections";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { docRef, serverTimestamp, writeInBatches, type DataStore } from "@/domain/data/store";
import {
  MAX_STORED_ROW_ERRORS,
  USAGE_IMPORT_TRANSITIONS,
  type UsageImport,
  type UsageImportFormat,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { assertTransition, authorize, notFound, type Actor } from "@/domain/services/access";
import type { FlagService } from "@/domain/services/flag-service";
import { MAX_AGGREGATES, aggregateUsage } from "@/domain/usage/aggregate";
import {
  UPLOAD_CONTENT_TYPES,
  UsageFileError,
  assertUploadSize,
  detectUploadFormat,
  parseUsageFile,
  sanitizeDisplayName,
  type RawRecord,
  type UploadFormat,
} from "@/domain/usage/parse-file";
import { validateUsageRecords } from "@/domain/usage/validate";
import { z } from "zod";

const importFileSchema = z.object({
  fileName: z.string().min(1).max(500),
  contentType: z.string().max(100),
  // Not instanceof: Uint8Arrays from another realm (or a Buffer) must pass too.
  bytes: z.custom<Uint8Array>((v) => ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]"),
});

export interface ProcessResult {
  importId: string;
  status: "completed" | "failed";
  totalRows: number;
  validRows: number;
  invalidRows: number;
  errorCount: number;
}

/**
 * Usage-log ingestion, entirely in memory on the server: the uploaded bytes
 * are validated (type, size, encoding, every row), aggregated, and dropped.
 * No file storage is used and the raw file is never persisted; only the import
 * record (counts, row errors) and per-flag aggregates are written to Firestore.
 * Lifecycle: pending → processing → completed | failed.
 */
export class UsageImportService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly flags: FlagService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Validates, records and processes one uploaded file (bounded by MAX_USAGE_IMPORT_BYTES). */
  async importFile(actor: Actor, organizationId: string, input: unknown): Promise<ProcessResult> {
    const parsed = importFileSchema.safeParse(input);
    if (!parsed.success) throw new ServiceError("invalid-argument", "Invalid file.");
    const { fileName, contentType, bytes } = parsed.data;
    let format: UploadFormat;
    try {
      // The file name and browser type are only hints; the content is validated below.
      format = detectUploadFormat(fileName, contentType);
      assertUploadSize(bytes.length);
    } catch (error) {
      throw new ServiceError("invalid-argument", (error as Error).message);
    }

    const importId = this.repos.usageImports.newId(organizationId);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "imports.manage", tx);
      tx.create(this.repos.usageImports.ref(organizationId, importId), this.newImport(organizationId, actor, {
        format,
        fileName: sanitizeDisplayName(fileName),
        storagePath: null,
        contentType: UPLOAD_CONTENT_TYPES[format],
        sizeBytes: bytes.length,
      }) as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "usage_import.created",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "usageImport", id: importId },
        metadata: { format, sizeBytes: bytes.length },
      });
    });

    await this.claim(actor, organizationId, importId);
    try {
      return { importId, ...(await this.finish(organizationId, importId, parseUsageFile(bytes, format))) };
    } catch (error) {
      return { importId, ...(await this.fail(organizationId, importId, error)) };
    }
  }

  // ---------- internals ----------

  private newImport(
    organizationId: string,
    actor: Actor,
    file: Pick<UsageImport, "fileName" | "storagePath" | "contentType" | "sizeBytes"> & { format: UsageImportFormat },
  ): Record<keyof UsageImport, unknown> {
    return {
      organizationId,
      ...file,
      status: "pending",
      totalRows: null,
      validRows: null,
      invalidRows: null,
      flagCount: null,
      aggregateCount: null,
      errorCount: 0,
      errors: [],
      error: null,
      uploadedBy: actor.uid,
      startedAt: null,
      completedAt: null,
      observedFrom: null,
      observedTo: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
  }

  /** Atomically moves pending → processing (prevents double processing). */
  private async claim(actor: Actor, organizationId: string, importId: string): Promise<UsageImport> {
    return this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "imports.manage", tx);
      const record = (await this.repos.usageImports.get(organizationId, importId, tx)) ?? notFound("Import");
      if (record.data.status !== "pending") {
        throw new ServiceError("conflict", "This import has already been processed.");
      }
      assertTransition(USAGE_IMPORT_TRANSITIONS, record.data.status, "processing", "import");
      tx.update(this.repos.usageImports.ref(organizationId, importId), {
        status: "processing",
        startedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return record.data;
    });
  }

  private async finish(organizationId: string, importId: string, records: RawRecord[]): Promise<Omit<ProcessResult, "importId">> {
    const repositories = await this.store.query(this.repos.repositories.collection(organizationId));
    const lookup = new Map<string, string>();
    for (const r of repositories) {
      lookup.set(r.id, r.id);
      lookup.set(r.data.fullName.toLowerCase(), r.id);
    }
    const result = validateUsageRecords(records, {
      organizationId,
      now: this.now(),
      resolveRepository: (value) => lookup.get(value) ?? lookup.get(value.toLowerCase()) ?? null,
    });
    const counts = {
      totalRows: result.totalRows,
      validRows: result.valid.length,
      invalidRows: result.invalidRows,
      errorCount: result.errors.length,
      errors: result.errors.slice(0, MAX_STORED_ROW_ERRORS),
    };

    if (!result.valid.length) {
      await this.update(organizationId, importId, "failed", {
        ...counts,
        error: { code: "no_valid_rows", message: "No rows passed validation. Fix the errors and upload again." },
      });
      return { status: "failed", ...counts };
    }

    const aggregates = aggregateUsage(result.valid);
    if (aggregates.length > MAX_AGGREGATES) {
      throw new UsageFileError("too_many_combinations", `More than ${MAX_AGGREGATES.toLocaleString("en")} distinct flag/environment/repository combinations.`);
    }
    const collection = usageAggregatesCollection(organizationId, importId);
    await writeInBatches(this.store, aggregates, (batch, a) => {
      batch.set(docRef(collection, a.id), {
        organizationId,
        importId,
        flagKey: a.flagKey,
        environment: a.environment,
        repositoryId: a.repositoryId,
        evaluations: a.evaluations,
        enabledEvaluations: a.enabledEvaluations,
        disabledEvaluations: a.disabledEvaluations,
        uniqueActors: a.uniqueActors,
        firstSeenAt: a.firstSeenAt,
        lastSeenAt: a.lastSeenAt,
        createdAt: serverTimestamp(),
      });
    });

    // Feed usage into the flag inventory (last usage date, environments, repositories).
    await this.flags.recordObservations(
      organizationId,
      aggregates.map((a) => ({
        key: a.flagKey,
        environment: a.environment,
        repositoryId: a.repositoryId ?? undefined,
        lastUsageDate: a.lastSeenAt,
        source: "import" as const,
      })),
    );

    await this.update(organizationId, importId, "completed", {
      ...counts,
      flagCount: new Set(aggregates.map((a) => a.flagKey)).size,
      aggregateCount: aggregates.length,
      observedFrom: new Date(Math.min(...aggregates.map((a) => a.firstSeenAt.getTime()))),
      observedTo: new Date(Math.max(...aggregates.map((a) => a.lastSeenAt.getTime()))),
    });
    return { status: "completed", ...counts };
  }

  private async fail(organizationId: string, importId: string, error: unknown): Promise<Omit<ProcessResult, "importId">> {
    const info =
      error instanceof UsageFileError
        ? { code: error.code, message: error.message }
        : { code: "processing_error", message: "Processing failed unexpectedly. Try again." };
    if (!(error instanceof UsageFileError)) console.error("Usage import processing failed", error);
    await this.update(organizationId, importId, "failed", { error: info });
    return { status: "failed", totalRows: 0, validRows: 0, invalidRows: 0, errorCount: 0 };
  }

  private async update(
    organizationId: string,
    importId: string,
    status: "completed" | "failed",
    patch: Partial<UsageImport>,
  ): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const record = (await this.repos.usageImports.get(organizationId, importId, tx)) ?? notFound("Import");
      assertTransition(USAGE_IMPORT_TRANSITIONS, record.data.status, status, "import");
      tx.update(this.repos.usageImports.ref(organizationId, importId), {
        ...patch,
        status,
        completedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  }
}
