"use server";

import { refresh } from "next/cache";
import { formatInviteCode } from "@/domain/organizations/invite-code";
import type { Role } from "@/domain/rbac/roles";
import { authenticatedAction } from "@/lib/server/action";
import { getOrganizationService } from "@/lib/server/services";
import type { ActionResult } from "@/types/common";

/** Returns the one-time invite code; the client turns it into a link to share. */
export async function inviteMemberAction(input: {
  orgId: string;
  email: string;
  role: Role;
}): Promise<ActionResult<{ code: string; email: string; expiresAt: string }>> {
  return authenticatedAction(
    async (actor) => {
      const { code, invitation } = await getOrganizationService().createInvitation(actor, input);
      refresh();
      return {
        code: formatInviteCode(code),
        email: invitation.email,
        expiresAt: invitation.expiresAt.toISOString(),
      };
    },
    { rateLimit: "expensive" },
  );
}

export async function changeRoleAction(input: {
  orgId: string;
  uid: string;
  role: Role;
}): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getOrganizationService().changeRole(actor, input);
    refresh();
  });
}

export async function removeMemberAction(input: {
  orgId: string;
  uid: string;
}): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getOrganizationService().removeMember(actor, input);
    refresh();
  });
}

export async function revokeInvitationAction(input: {
  orgId: string;
  inviteId: string;
}): Promise<ActionResult> {
  return authenticatedAction(async (actor) => {
    await getOrganizationService().revokeInvitation(actor, input);
    refresh();
  });
}
