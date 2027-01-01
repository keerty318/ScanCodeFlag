import type { Metadata } from "next";
import { TeamManager } from "@/components/settings/team-manager";
import { getOrganizationService } from "@/lib/server/services";
import { requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Team" };

export default async function TeamPage() {
  const workspace = await requireWorkspace();
  // listTeam re-checks membership and only returns invitations to admins.
  const { members, invitations } = await getOrganizationService().listTeam(
    toActor(workspace.user),
    workspace.active.organization.id,
  );

  return (
    <TeamManager
      members={members.map((m) => ({
        uid: m.uid,
        email: m.email,
        displayName: m.displayName,
        role: m.role,
        joinedAt: m.joinedAt.toISOString(),
      }))}
      invitations={invitations.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt.toISOString(),
      }))}
    />
  );
}
