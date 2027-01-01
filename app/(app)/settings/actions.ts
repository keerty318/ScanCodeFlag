"use server";

import { refresh } from "next/cache";
import { authenticatedAction } from "@/lib/server/action";
import { clearActiveOrgCookie } from "@/lib/server/active-org";
import { z } from "zod";
import { parseInput } from "@/domain/services/access";
import { getDomainServices, getOrganizationService } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

export async function updateOrganizationAction(input: {
  orgId: string;
  name: string;
}): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getOrganizationService().updateOrganization(actor, input);
    refresh();
  });
}

export async function leaveOrganizationAction(input: { orgId: string }): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getOrganizationService().removeMember(actor, { orgId: input.orgId, uid: actor.uid });
    await clearActiveOrgCookie();
  });
}

const aiSettingsInput = z
  .object({
    orgId: z.string().min(1).max(128),
    enabled: z.boolean(),
    redactCode: z.boolean(),
    maxFlagsPerScan: z.number().int().min(1).max(500),
    maxCodeFindingsPerScan: z.number().int().min(0).max(500),
    /** Required (once) to send code excerpts: the admin confirms the organization allows it. */
    acknowledgeCodeSharing: z.boolean().optional(),
  })
  .strict();

/** Admins only (the service checks org.manage). AI only explains findings; it never decides. */
export async function updateAiSettingsAction(input: z.input<typeof aiSettingsInput>): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    const { orgId, acknowledgeCodeSharing, ...changes } = parseInput(aiSettingsInput, input);
    await getDomainServices().settings.update(actor, orgId, "ai", changes, { acknowledgeCodeSharing });
    refresh();
  });
}

const mergePolicyInput = z
  .object({
    orgId: z.string().min(1).max(128),
    requirePassingChecks: z.boolean(),
    allowMergeWithoutChecks: z.boolean(),
    requiredCheckNames: z.array(z.string().trim().min(1).max(200)).max(20),
  })
  .strict();

/** Admins only (org.manage, checked by the service). Policies can only add requirements on top of GitHub's own rules. */
export async function updateMergePolicyAction(input: z.input<typeof mergePolicyInput>): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    const { orgId, ...changes } = parseInput(mergePolicyInput, input);
    await getDomainServices().settings.update(actor, orgId, "cleanup", changes);
    refresh();
  });
}

const detectionRulesInput = z
  .object({
    orgId: z.string().min(1).max(128),
    sdkFunctionNames: z.array(z.string()).max(50),
    includeGlobs: z.array(z.string()).max(50),
    excludeGlobs: z.array(z.string()).max(50),
  })
  .strict();

/** Admins only (org.manage, checked by the service). Values are validated against settings.scanning by the service. */
export async function updateDetectionRulesAction(input: z.input<typeof detectionRulesInput>): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    const { orgId, ...changes } = parseInput(detectionRulesInput, input);
    await getDomainServices().settings.update(actor, orgId, "scanning", changes);
    refresh();
  });
}
