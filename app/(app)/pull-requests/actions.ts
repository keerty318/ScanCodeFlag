"use server";

import { refresh } from "next/cache";
import type { PullRequestStatus } from "@/domain/models/pull-request";
import type { AcceptResult, CreatePullRequestResult, DeclineResult } from "@/domain/services/pull-request-service";
import { authenticatedAction } from "@/lib/server/action";
import { getDomainServices } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/**
 * Pull request Server Actions. Creating a PR requires the explicit approval
 * fields (`approve: true` and the typed flag key); PullRequestService re-checks
 * the role, the approved patch and diff integrity, and audits every step.
 */

export async function createPullRequestAction(input: {
  orgId: string;
  patchId: string;
  approve: boolean;
  confirmFlagKey: string;
  draft?: boolean;
}): Promise<ActionResult<CreatePullRequestResult>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().pullRequests.create(actor, input.orgId, {
        patchId: input.patchId,
        approve: input.approve,
        confirmFlagKey: input.confirmFlagKey,
        draft: input.draft ?? false,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function retryPullRequestAction(input: {
  orgId: string;
  pullRequestId: string;
}): Promise<ActionResult<CreatePullRequestResult>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().pullRequests.retry(
        actor,
        input.orgId,
        input.pullRequestId,
      );
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

/** Accept = merge on GitHub; the service re-verifies everything and GitHub enforces protection rules. */
export async function acceptPullRequestAction(input: {
  orgId: string;
  pullRequestId: string;
  approve: boolean;
  confirmFlagKey: string;
  mergeMethod?: "merge" | "squash" | "rebase";
  acknowledgeNoChecks?: boolean;
}): Promise<ActionResult<AcceptResult>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().pullRequests.accept(actor, input.orgId, input.pullRequestId, {
        approve: input.approve,
        confirmFlagKey: input.confirmFlagKey,
        mergeMethod: input.mergeMethod,
        acknowledgeNoChecks: input.acknowledgeNoChecks ?? false,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

/** Decline = never merge; optionally close the PR on GitHub. */
export async function declinePullRequestAction(input: {
  orgId: string;
  pullRequestId: string;
  confirm: boolean;
  closeOnGitHub: boolean;
  reason: string;
}): Promise<ActionResult<DeclineResult>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().pullRequests.decline(actor, input.orgId, input.pullRequestId, {
        confirm: input.confirm,
        closeOnGitHub: input.closeOnGitHub,
        reason: input.reason,
      });
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function syncPullRequestAction(input: {
  orgId: string;
  pullRequestId: string;
}): Promise<ActionResult<{ status: PullRequestStatus; changed: boolean }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getDomainServices().pullRequests.sync(
        actor,
        input.orgId,
        input.pullRequestId,
      );
      refresh();
      return result;
    },
    { rateLimit: "expensive" },
  );
}
