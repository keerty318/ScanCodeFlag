import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Can } from "@/components/auth/can";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { TeamManager, type TeamMember } from "@/components/settings/team-manager";
import type { Role } from "@/domain/rbac/roles";

const actions = vi.hoisted(() => ({
  changeRoleAction: vi.fn(),
  removeMemberAction: vi.fn(),
  revokeInvitationAction: vi.fn(),
  inviteMemberAction: vi.fn(),
}));
vi.mock("@/app/(app)/settings/team/actions", () => actions);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const members: TeamMember[] = [
  {
    uid: "alice",
    email: "alice@acme.dev",
    displayName: "Alice",
    role: "admin",
    joinedAt: "2026-01-01T00:00:00Z",
  },
  {
    uid: "bob",
    email: "bob@acme.dev",
    displayName: "Bob",
    role: "viewer",
    joinedAt: "2026-01-02T00:00:00Z",
  },
];

function workspace(role: Role, uid = "alice"): WorkspaceValue {
  return {
    user: { uid, email: `${uid}@acme.dev`, displayName: uid, photoURL: null },
    organization: { id: "org1", name: "Acme", role },
    organizations: [{ id: "org1", name: "Acme", role }],
  };
}

function renderTeam(role: Role, uid?: string) {
  return render(
    <WorkspaceProvider value={workspace(role, uid)}>
      <TeamManager
        members={members}
        invitations={[
          {
            id: "a".repeat(64),
            email: "carol@acme.dev",
            role: "maintainer",
            expiresAt: "2026-01-09T00:00:00Z",
          },
        ]}
      />
    </WorkspaceProvider>,
  );
}

beforeEach(() => vi.clearAllMocks());

describe("team management UI", () => {
  it.each(["viewer", "maintainer"] as const)("is read-only for a %s", (role) => {
    renderTeam(role, "bob");
    expect(screen.queryByRole("button", { name: "Invite member" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /remove/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Pending invitations")).not.toBeInTheDocument();
    expect(screen.getByText(/Only admins can change roles/)).toBeInTheDocument();
  });

  it("gives admins invite, role, remove and revoke controls", () => {
    renderTeam("admin");
    expect(screen.getByRole("button", { name: "Invite member" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Role for Bob" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Bob" })).toBeInTheDocument();
    // Admins can't remove themselves from the table (they use "Leave organization").
    expect(screen.queryByRole("button", { name: "Remove Alice" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Revoke invitation for carol@acme.dev" }),
    ).toBeInTheDocument();
  });

  it("asks for confirmation before removing a member", async () => {
    actions.removeMemberAction.mockResolvedValue({ ok: true, data: undefined });
    renderTeam("admin");
    await userEvent.click(screen.getByRole("button", { name: "Remove Bob" }));
    expect(actions.removeMemberAction).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Remove member" }));
    expect(actions.removeMemberAction).toHaveBeenCalledWith({ orgId: "org1", uid: "bob" });
  });
});

describe("<Can>", () => {
  const guarded = (role: Role) =>
    render(
      <WorkspaceProvider value={workspace(role)}>
        <Can permission="cleanup.approve" fallback={<span>no access</span>}>
          <button>Approve cleanup</button>
        </Can>
        <Can permission="pr.create">
          <button>Create pull request</button>
        </Can>
      </WorkspaceProvider>,
    );

  it("hides cleanup approval and PR creation from viewers", () => {
    guarded("viewer");
    expect(screen.queryByRole("button", { name: "Approve cleanup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create pull request" })).not.toBeInTheDocument();
    expect(screen.getByText("no access")).toBeInTheDocument();
  });

  it("shows them to maintainers", () => {
    guarded("maintainer");
    expect(screen.getByRole("button", { name: "Approve cleanup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create pull request" })).toBeInTheDocument();
  });
});
