"use server";

import { refresh } from "next/cache";
import { ServiceError } from "@/domain/organizations/errors";
import { authenticatedAction } from "@/lib/server/action";
import { setActiveOrgCookie } from "@/lib/server/active-org";
import { getOrganizationService } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/** Switches the active organization after verifying membership server-side. */
export async function selectOrganizationAction(orgId: string): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    if (typeof orgId !== "string" || !orgId) {
      throw new ServiceError("invalid-argument", "Choose an organization.");
    }
    const memberships = await getOrganizationService().listMemberships(actor.uid);
    if (!memberships.some((m) => m.organization.id === orgId)) {
      throw new ServiceError("permission-denied", "You are not a member of that organization.");
    }
    await setActiveOrgCookie(orgId);
    refresh();
  });
}
