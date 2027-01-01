"use server";

import { refresh } from "next/cache";
import { authenticatedAction } from "@/lib/server/action";
import { getDomainServices } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Scan Server Actions. The service re-checks the caller's role in Firestore
 * and writes audit entries; processing continues asynchronously after the
 * response (queue driver), with progress streamed to clients via Firestore.
 */

export async function startScanAction(input: {
  orgId: string;
  repositoryId: string;
  branch?: string;
  idempotencyKey?: string;
}): Promise<ActionResult<{ scanId: string; created: boolean }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().scans.start(actor, input.orgId, {
        repositoryId: input.repositoryId,
        branch: input.branch,
        idempotencyKey: input.idempotencyKey,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function cancelScanAction(input: {
  orgId: string;
  scanId: string;
}): Promise<ActionResult<{ state: "cancelled" | "cancelling" }>> {
  return authenticatedAction((actor) =>
    getDomainServices().scans.cancel(actor, input.orgId, input.scanId),
  );
}

export async function retryScanAction(input: {
  orgId: string;
  scanId: string;
}): Promise<ActionResult<{ scanId: string; created: boolean }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().scans.retry(actor, input.orgId, input.scanId);
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}
