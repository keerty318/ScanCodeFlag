"use server";

import { refresh } from "next/cache";
import type {
  FindingActionInput,
  FindingStatus,
  OverrideClassificationInput,
} from "@/domain/models/finding";
import type { PatchStatus } from "@/domain/models/patch";
import { authenticatedAction } from "@/lib/server/action";
import { getDomainServices } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Finding triage Server Actions. FindingService re-checks the caller's role in
 * Firestore, validates the transition and input with Zod, and writes an audit
 * entry in the same transaction. Nothing here creates pull requests or
 * changes repository code: patches are generated for review and approval only.
 */

export async function findingActionAction(input: {
  orgId: string;
  findingId: string;
  action: FindingActionInput;
}): Promise<ActionResult<{ status: FindingStatus; changed: boolean }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().findings.act(
      actor,
      input.orgId,
      input.findingId,
      input.action,
    );
    refresh();
    return result;
  });
}

export async function overrideClassificationAction(input: {
  orgId: string;
  findingId: string;
  override: OverrideClassificationInput;
}): Promise<ActionResult<null>> {
  return authenticatedAction(async (actor) => {
    await getDomainServices().findings.overrideClassification(
      actor,
      input.orgId,
      input.findingId,
      input.override,
    );
    refresh();
    return null;
  });
}

export async function addFindingCommentAction(input: {
  orgId: string;
  findingId: string;
  body: string;
}): Promise<ActionResult<{ commentId: string }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().comments.add(actor, input.orgId, {
      targetType: "finding",
      targetId: input.findingId,
      body: input.body,
    });
    refresh();
    return result;
  });
}

// ---------------------------------------------------------------- cleanup patches

export async function generatePatchAction(input: {
  orgId: string;
  findingId: string;
  files?: string[];
}): Promise<ActionResult<{ patchId: string; status: PatchStatus }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().patches.generate(actor, input.orgId, {
        findingId: input.findingId,
        files: input.files,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function approvePatchAction(input: {
  orgId: string;
  patchId: string;
  reviewedDiff: boolean;
  note?: string;
}): Promise<ActionResult<null>> {
  return authenticatedAction(async (actor) => {
    await getDomainServices().patches.approve(actor, input.orgId, input.patchId, {
      reviewedDiff: input.reviewedDiff,
      note: input.note,
    });
    refresh();
    return null;
  });
}

export async function rejectPatchAction(input: {
  orgId: string;
  patchId: string;
  reason: string;
}): Promise<ActionResult<null>> {
  return authenticatedAction(async (actor) => {
    await getDomainServices().patches.reject(actor, input.orgId, input.patchId, {
      reason: input.reason,
    });
    refresh();
    return null;
  });
}
