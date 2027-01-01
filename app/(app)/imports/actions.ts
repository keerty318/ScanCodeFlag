"use server";

import { refresh } from "next/cache";
import { MAX_USAGE_IMPORT_BYTES } from "@/domain/models/usage-import";
import { ServiceError } from "@/domain/organizations/errors";
import type { ProcessResult } from "@/domain/services/usage-import-service";
import { authenticatedAction } from "@/lib/server/action";
import { getDomainServices } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Uploads one usage-log file and processes it in memory on the server (no file
 * storage). The form carries `orgId` and `file`; the server re-validates the
 * type, size and every row, and keeps only the import record and aggregates.
 */
export async function importUsageFileAction(form: FormData): Promise<ActionResult<ProcessResult>> {
  return authenticatedAction(
    async (actor) => {
      const orgId = form.get("orgId");
      const file = form.get("file");
      if (typeof orgId !== "string" || !(file instanceof File)) throw new ServiceError("invalid-argument", "Choose a CSV or JSON file to upload.");
      // Checked before reading, so an oversized body is never buffered twice.
      if (file.size > MAX_USAGE_IMPORT_BYTES) throw new ServiceError("invalid-argument", `Files must be ${MAX_USAGE_IMPORT_BYTES / 1024 / 1024} MB or smaller.`);
      const result = await getDomainServices().usageImports.importFile(actor, orgId, {
        fileName: file.name,
        contentType: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}
