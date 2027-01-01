"use server";

import { authenticatedAction } from "@/lib/server/action";
import type { ActionResult } from "@/types/common";
import { setActiveOrgCookie } from "@/lib/server/active-org";
import { getOrganizationService } from "@/lib/server/services";

export async function createOrganizationAction(input: {
  name: string;
}): Promise<ActionResult<{ orgId: string }>> {
  return authenticatedAction(
    async (actor) => {
      const result = await getOrganizationService().createOrganization(actor, input);
      await setActiveOrgCookie(result.orgId);
      return result;
    },
    { rateLimit: "expensive" },
  );
}

export async function acceptInvitationAction(input: {
  code: string;
}): Promise<ActionResult<{ orgId: string }>> {
  return authenticatedAction(async (actor) => {
    const result = await getOrganizationService().acceptInvitation(actor, input);
    await setActiveOrgCookie(result.orgId);
    return result;
  });
}
