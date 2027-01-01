"use server";

import { refresh } from "next/cache";
import type { PatchStatus } from "@/domain/models/patch";
import type { CreatePullRequestResult } from "@/domain/services/pull-request-service";
import { authenticatedAction } from "@/lib/server/action";
import { getDomainServices } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Unused-code cleanup Server Actions. CodeCleanupService re-checks the
 * caller's role in Firestore, validates input with Zod and audits every
 * decision. Proposing never writes to GitHub; accepting creates a branch,
 * one commit and a pull request (never a push to the base branch); rejecting
 * changes nothing on GitHub except closing an unmerged PR it had opened.
 */

export async function proposeCleanupAction(input: { orgId: string; codeFindingIds: string[] }): Promise<ActionResult<{ patchId: string; status: PatchStatus }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().codeCleanup.propose(actor, input.orgId, { codeFindingIds: input.codeFindingIds });
    refresh();
    return result;
  }, { rateLimit: "expensive" });
}

export async function acceptCleanupAction(input: { orgId: string; patchId: string; reviewedDiff: boolean; draft?: boolean }): Promise<ActionResult<CreatePullRequestResult & { stale?: boolean }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().codeCleanup.accept(actor, input.orgId, { patchId: input.patchId, reviewedDiff: input.reviewedDiff, draft: input.draft ?? false });
    refresh();
    return result;
  }, { rateLimit: "expensive" });
}

export async function rejectCleanupAction(input: { orgId: string; patchId: string; reason?: string }): Promise<ActionResult<{ closedPullRequest: boolean }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().codeCleanup.reject(actor, input.orgId, { patchId: input.patchId, reason: input.reason });
    refresh();
    return result;
  });
}

/** Rejects one change of a proposal and regenerates the proposal for the others. Nothing changes on GitHub. */
export async function leaveOutCleanupItemAction(input: { orgId: string; patchId: string; codeFindingId: string; reason?: string }): Promise<ActionResult<{ patchId: string; status: PatchStatus }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().codeCleanup.leaveOut(actor, input.orgId, { patchId: input.patchId, codeFindingId: input.codeFindingId, reason: input.reason });
    refresh();
    return result;
  }, { rateLimit: "expensive" });
}

export async function reopenCodeFindingAction(input: { orgId: string; codeFindingId: string }): Promise<ActionResult<null>> {
  return authenticatedAction(async (actor) => {
    await getDomainServices().codeCleanup.reopen(actor, input.orgId, input.codeFindingId);
    refresh();
    return null;
  });
}

export async function explainCodeFindingAction(input: { orgId: string; codeFindingId: string }): Promise<ActionResult<{ status: string }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().codeCleanup.explain(actor, input.orgId, input.codeFindingId);
    refresh();
    return result;
  }, { rateLimit: "expensive" });
}

export async function syncCleanupPullRequestAction(input: { orgId: string; pullRequestId: string }): Promise<ActionResult<{ status: string; changed: boolean }>> {
  return authenticatedAction(async (actor) => {
    const result = await getDomainServices().pullRequests.sync(actor, input.orgId, input.pullRequestId);
    refresh();
    return result;
  });
}
