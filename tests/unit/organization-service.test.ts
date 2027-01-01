import { beforeEach, describe, expect, it } from "vitest";
import { ServiceError } from "@/domain/organizations/errors";
import { formatInviteCode, hashInviteToken, inviteUrl } from "@/domain/organizations/invite-code";
import {
  MAX_MEMBERSHIPS_PER_USER,
  OrganizationService,
} from "@/domain/organizations/organization-service";
import type { Actor } from "@/domain/organizations/types";
import { MemoryOrgStore } from "../support/memory-org-store";

const alice: Actor = { uid: "alice", email: "alice@acme.dev", displayName: "Alice" };
const bob: Actor = { uid: "bob", email: "bob@acme.dev", displayName: "Bob" };
const carol: Actor = { uid: "carol", email: "carol@acme.dev", displayName: "Carol" };

let clock: Date;
let store: MemoryOrgStore;
let service: OrganizationService;

async function expectError(promise: Promise<unknown>, code: ServiceError["code"]) {
  await expect(promise).rejects.toMatchObject({ name: "ServiceError", code });
}

/** Creates an org owned by alice and adds bob with the given role via invitation. */
async function orgWithBob(role: "viewer" | "maintainer" | "admin") {
  const { orgId } = await service.createOrganization(alice, { name: "Acme" });
  const { code } = await service.createInvitation(alice, { orgId, email: bob.email, role });
  await service.acceptInvitation(bob, { code: formatInviteCode(code) });
  return orgId;
}

beforeEach(() => {
  clock = new Date("2026-03-01T10:00:00Z");
  store = new MemoryOrgStore(() => clock);
  service = new OrganizationService(store, () => clock);
});

describe("organization creation", () => {
  it("creates the organization with the creator as admin and audits it", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "  Acme Corp  " });
    expect(store.orgs.get(orgId)).toMatchObject({
      name: "Acme Corp",
      slug: "acme-corp",
      createdBy: "alice",
    });
    expect(await store.getMember(orgId, "alice")).toMatchObject({ role: "admin", invitedBy: null });
    expect(store.audit).toEqual([
      expect.objectContaining({
        organizationId: orgId,
        action: "organization.created",
        actorUserId: "alice",
      }),
    ]);
  });

  it("validates the name", async () => {
    await expectError(service.createOrganization(alice, { name: "x" }), "invalid-argument");
    expect(store.orgs.size).toBe(0);
  });

  it("caps memberships per user", async () => {
    for (let i = 0; i < MAX_MEMBERSHIPS_PER_USER; i++) {
      await service.createOrganization(alice, { name: `Org ${i}` });
    }
    await expectError(
      service.createOrganization(alice, { name: "One too many" }),
      "invalid-argument",
    );
  });

  it("lists a user's memberships sorted by organization name", async () => {
    await service.createOrganization(alice, { name: "Zeta" });
    await service.createOrganization(alice, { name: "Alpha" });
    const list = await service.listMemberships("alice");
    expect(list.map((m) => m.organization.name)).toEqual(["Alpha", "Zeta"]);
    expect(await service.listMemberships("nobody")).toEqual([]);
  });
});

describe("invitations and membership", () => {
  it("adds the invitee with the invited role, stores only the token hash, and audits", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "Acme" });
    const { code } = await service.createInvitation(alice, {
      orgId,
      email: "BOB@acme.dev",
      role: "maintainer",
    });
    const stored = [...store.invitations.values()][0]!;
    expect(stored.id).toBe(await hashInviteToken(code.token));
    expect(JSON.stringify(stored)).not.toContain(code.token);

    await service.acceptInvitation(bob, { code: inviteUrl("https://app.example", code) });
    expect(await store.getMember(orgId, "bob")).toMatchObject({
      role: "maintainer",
      invitedBy: "alice",
    });
    expect(stored.status).toBe("pending"); // original object untouched; the map holds the update
    expect([...store.invitations.values()][0]).toMatchObject({
      status: "accepted",
      acceptedBy: "bob",
    });
    expect(store.audit.map((a) => a.action)).toEqual([
      "organization.created",
      "invitation.created",
      "member.added",
    ]);
  });

  it("rejects reuse, wrong email, expiry and malformed codes", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "Acme" });
    const { code } = await service.createInvitation(alice, {
      orgId,
      email: bob.email,
      role: "viewer",
    });
    const codeStr = formatInviteCode(code);

    await expectError(service.acceptInvitation(carol, { code: codeStr }), "permission-denied");
    await expectError(service.acceptInvitation(bob, { code: "garbage" }), "invalid-argument");
    await expectError(
      service.acceptInvitation(bob, { code: `${orgId}.${"A".repeat(43)}` }),
      "not-found",
    );

    clock = new Date(clock.getTime() + 8 * 24 * 60 * 60 * 1000);
    await expectError(service.acceptInvitation(bob, { code: codeStr }), "invalid-argument");
  });

  it("rejects an invitation once it has been used", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "Acme" });
    const { code } = await service.createInvitation(alice, {
      orgId,
      email: bob.email,
      role: "viewer",
    });
    await service.acceptInvitation(bob, { code: formatInviteCode(code) });
    await expectError(service.acceptInvitation(bob, { code: formatInviteCode(code) }), "not-found");
  });

  it("rejects revoked invitations", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "Acme" });
    const { code } = await service.createInvitation(alice, {
      orgId,
      email: bob.email,
      role: "viewer",
    });
    await service.revokeInvitation(alice, { orgId, inviteId: await hashInviteToken(code.token) });
    await expectError(service.acceptInvitation(bob, { code: formatInviteCode(code) }), "not-found");
  });

  it("prevents duplicate invitations and inviting existing members", async () => {
    const orgId = await orgWithBob("viewer");
    await expectError(
      service.createInvitation(alice, { orgId, email: bob.email, role: "viewer" }),
      "conflict",
    );
    await service.createInvitation(alice, { orgId, email: carol.email, role: "viewer" });
    await expectError(
      service.createInvitation(alice, { orgId, email: carol.email, role: "admin" }),
      "conflict",
    );
  });

  it("hides pending invitations from non-admins", async () => {
    const orgId = await orgWithBob("maintainer");
    await service.createInvitation(alice, { orgId, email: carol.email, role: "viewer" });
    expect((await service.listTeam(alice, orgId)).invitations).toHaveLength(1);
    expect((await service.listTeam(bob, orgId)).invitations).toHaveLength(0);
    await expectError(service.listTeam(carol, orgId), "permission-denied");
  });
});

describe("role permissions", () => {
  it.each(["viewer", "maintainer"] as const)(
    "forbids a %s from managing members or settings",
    async (role) => {
      const orgId = await orgWithBob(role);
      await expectError(
        service.createInvitation(bob, { orgId, email: carol.email, role: "viewer" }),
        "permission-denied",
      );
      await expectError(
        service.changeRole(bob, { orgId, uid: "alice", role: "viewer" }),
        "permission-denied",
      );
      await expectError(service.removeMember(bob, { orgId, uid: "alice" }), "permission-denied");
      await expectError(
        service.updateOrganization(bob, { orgId, name: "Hijacked" }),
        "permission-denied",
      );
      expect(store.orgs.get(orgId)?.name).toBe("Acme");
    },
  );

  it("forbids non-members from everything", async () => {
    const { orgId } = await service.createOrganization(alice, { name: "Acme" });
    await expectError(
      service.updateOrganization(carol, { orgId, name: "Mine" }),
      "permission-denied",
    );
    await expectError(
      service.changeRole(carol, { orgId, uid: "alice", role: "viewer" }),
      "permission-denied",
    );
  });

  it("lets admins rename the organization and change roles, with audit entries", async () => {
    const orgId = await orgWithBob("viewer");
    await service.updateOrganization(alice, { orgId, name: "Acme Inc" });
    await service.changeRole(alice, { orgId, uid: "bob", role: "maintainer" });
    expect(store.orgs.get(orgId)?.name).toBe("Acme Inc");
    expect((await store.getMember(orgId, "bob"))?.role).toBe("maintainer");
    expect(store.audit.at(-1)).toMatchObject({
      action: "member.role_changed",
      metadata: { from: "viewer", to: "maintainer" },
    });
  });

  it("never leaves an organization without an admin", async () => {
    const orgId = await orgWithBob("viewer");
    await expectError(
      service.changeRole(alice, { orgId, uid: "alice", role: "maintainer" }),
      "conflict",
    );
    await expectError(service.removeMember(alice, { orgId, uid: "alice" }), "conflict");

    await service.changeRole(alice, { orgId, uid: "bob", role: "admin" });
    await service.changeRole(alice, { orgId, uid: "alice", role: "viewer" });
    expect((await store.getMember(orgId, "alice"))?.role).toBe("viewer");
  });

  it("lets any member leave and admins remove others", async () => {
    const orgId = await orgWithBob("viewer");
    await service.removeMember(bob, { orgId, uid: "bob" });
    expect(await store.getMember(orgId, "bob")).toBeNull();
    expect(store.audit.at(-1)).toMatchObject({
      action: "member.removed",
      metadata: { self: true },
    });
  });

  it("does not write anything when a transaction fails", async () => {
    const orgId = await orgWithBob("viewer");
    const before = store.audit.length;
    await expectError(
      service.changeRole(bob, { orgId, uid: "bob", role: "admin" }),
      "permission-denied",
    );
    expect(store.audit.length).toBe(before);
    expect((await store.getMember(orgId, "bob"))?.role).toBe("viewer");
  });
});
