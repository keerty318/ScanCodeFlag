import { hasPermission, type Permission, type Role } from "@/domain/rbac/roles";
import { ServiceError } from "@/domain/organizations/errors";
import {
  INVITE_TTL_DAYS,
  generateInviteToken,
  hashInviteToken,
  parseInviteCode,
  type InviteCode,
} from "@/domain/organizations/invite-code";
import {
  acceptInvitationSchema,
  changeRoleSchema,
  createInvitationSchema,
  createOrganizationSchema,
  invitationTargetSchema,
  memberTargetSchema,
  slugify,
  updateOrganizationSchema,
} from "@/domain/organizations/schemas";
import type {
  Actor,
  InvitationRecord,
  MemberRecord,
  MembershipWithOrganization,
  OrgStore,
} from "@/domain/organizations/types";
import type { z } from "zod";

/** Maximum organizations a single user may belong to (abuse guard). */
export const MAX_MEMBERSHIPS_PER_USER = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ServiceError("invalid-argument", result.error.issues[0]?.message ?? "Invalid input.");
  }
  return result.data;
}

function authorize(member: MemberRecord | null, permission: Permission): MemberRecord {
  if (!member) throw new ServiceError("permission-denied", "You are not a member of this organization.");
  if (!hasPermission(member.role, permission)) {
    throw new ServiceError("permission-denied", "Your role does not allow this action.");
  }
  return member;
}

/**
 * Organization, membership and invitation use cases. Every mutation:
 *  - validates input with Zod,
 *  - re-reads the actor's membership inside the transaction (never trusts the client),
 *  - writes an audit log entry in the same transaction.
 */
export class OrganizationService {
  constructor(
    private readonly store: OrgStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ---------- queries ----------

  async listMemberships(uid: string): Promise<MembershipWithOrganization[]> {
    const memberships = await this.store.listMembershipsForUser(uid);
    if (!memberships.length) return [];
    const orgs = new Map(
      (await this.store.getOrganizations(memberships.map((m) => m.organizationId))).map((o) => [o.id, o]),
    );
    return memberships
      .flatMap((membership) => {
        const organization = orgs.get(membership.organizationId);
        return organization ? [{ membership, organization }] : [];
      })
      .sort((a, b) => a.organization.name.localeCompare(b.organization.name));
  }

  async listTeam(actor: Actor, orgId: string) {
    authorize(await this.store.getMember(orgId, actor.uid), "org.read");
    const members = (await this.store.listMembers(orgId)).sort(
      (a, b) => a.joinedAt.getTime() - b.joinedAt.getTime(),
    );
    const canManage = hasPermission(
      members.find((m) => m.uid === actor.uid)?.role,
      "members.manage",
    );
    const invitations = canManage
      ? (await this.store.listInvitations(orgId, "pending")).filter(
          (i) => i.expiresAt.getTime() > this.now().getTime(),
        )
      : [];
    return { members, invitations };
  }

  // ---------- organizations ----------

  async createOrganization(actor: Actor, input: unknown): Promise<{ orgId: string }> {
    const { name } = parse(createOrganizationSchema, input);
    const existing = await this.store.listMembershipsForUser(actor.uid);
    if (existing.length >= MAX_MEMBERSHIPS_PER_USER) {
      throw new ServiceError(
        "invalid-argument",
        `You can belong to at most ${MAX_MEMBERSHIPS_PER_USER} organizations.`,
      );
    }

    const orgId = this.store.newOrganizationId();
    await this.store.runTransaction(async (tx) => {
      tx.createOrganization(orgId, { name, slug: slugify(name), createdBy: actor.uid });
      tx.createMember(orgId, {
        uid: actor.uid,
        role: "admin",
        email: actor.email,
        displayName: actor.displayName,
        invitedBy: null,
      });
      tx.appendAudit({
        organizationId: orgId,
        action: "organization.created",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "organization", id: orgId },
        metadata: { name },
      });
    });
    return { orgId };
  }

  async updateOrganization(actor: Actor, input: unknown): Promise<void> {
    const { orgId, name } = parse(updateOrganizationSchema, input);
    await this.store.runTransaction(async (tx) => {
      authorize(await tx.getMember(orgId, actor.uid), "org.manage");
      const org = await tx.getOrganization(orgId);
      if (!org) throw new ServiceError("not-found", "Organization not found.");
      tx.updateOrganization(orgId, { name, slug: slugify(name) });
      tx.appendAudit({
        organizationId: orgId,
        action: "organization.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "organization", id: orgId },
        metadata: { from: org.name, to: name },
      });
    });
  }

  // ---------- invitations ----------

  /** Creates an invitation and returns the one-time code. The token is never stored. */
  async createInvitation(
    actor: Actor,
    input: unknown,
  ): Promise<{ code: InviteCode; invitation: Pick<InvitationRecord, "email" | "role" | "expiresAt"> }> {
    const { orgId, email, role } = parse(createInvitationSchema, input);
    authorize(await this.store.getMember(orgId, actor.uid), "members.manage");

    const [members, pending] = await Promise.all([
      this.store.listMembers(orgId),
      this.store.listInvitations(orgId, "pending"),
    ]);
    if (members.some((m) => m.email?.toLowerCase() === email)) {
      throw new ServiceError("conflict", "That person is already a member.");
    }
    const now = this.now();
    if (pending.some((i) => i.email === email && i.expiresAt.getTime() > now.getTime())) {
      throw new ServiceError("conflict", "An invitation for this email is already pending. Revoke it first.");
    }

    const token = generateInviteToken();
    const inviteId = await hashInviteToken(token);
    const expiresAt = new Date(now.getTime() + INVITE_TTL_DAYS * DAY_MS);

    await this.store.runTransaction(async (tx) => {
      authorize(await tx.getMember(orgId, actor.uid), "members.manage");
      tx.createInvitation(orgId, inviteId, { email, role, createdBy: actor.uid, expiresAt });
      tx.appendAudit({
        organizationId: orgId,
        action: "invitation.created",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "invitation", id: inviteId },
        metadata: { email, role },
      });
    });
    return { code: { orgId, token }, invitation: { email, role, expiresAt } };
  }

  async revokeInvitation(actor: Actor, input: unknown): Promise<void> {
    const { orgId, inviteId } = parse(invitationTargetSchema, input);
    await this.store.runTransaction(async (tx) => {
      authorize(await tx.getMember(orgId, actor.uid), "members.manage");
      const invitation = await tx.getInvitation(orgId, inviteId);
      if (!invitation || invitation.status !== "pending") {
        throw new ServiceError("not-found", "Invitation not found or no longer pending.");
      }
      tx.updateInvitation(orgId, inviteId, { status: "revoked", acceptedBy: null });
      tx.appendAudit({
        organizationId: orgId,
        action: "invitation.revoked",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "invitation", id: inviteId },
        metadata: { email: invitation.email },
      });
    });
  }

  async acceptInvitation(actor: Actor, input: unknown): Promise<{ orgId: string }> {
    const { code } = parse(acceptInvitationSchema, input);
    const parsed = parseInviteCode(code);
    if (!parsed) throw new ServiceError("invalid-argument", "That invitation link or code is not valid.");
    const inviteId = await hashInviteToken(parsed.token);
    const { orgId } = parsed;

    await this.store.runTransaction(async (tx) => {
      const invitation = await tx.getInvitation(orgId, inviteId);
      const existing = await tx.getMember(orgId, actor.uid);

      // One message for unknown, revoked and used invitations: don't confirm which codes exist.
      if (!invitation || invitation.status !== "pending") {
        throw new ServiceError("not-found", "This invitation is invalid or has already been used.");
      }
      if (invitation.expiresAt.getTime() <= this.now().getTime()) {
        throw new ServiceError("invalid-argument", "This invitation has expired. Ask an admin for a new one.");
      }
      if (!actor.email || actor.email.toLowerCase() !== invitation.email) {
        throw new ServiceError(
          "permission-denied",
          `This invitation was sent to a different email address. Sign in as ${invitation.email} to accept it.`,
        );
      }
      if (existing) throw new ServiceError("conflict", "You are already a member of this organization.");

      tx.createMember(orgId, {
        uid: actor.uid,
        role: invitation.role,
        email: actor.email,
        displayName: actor.displayName,
        invitedBy: invitation.createdBy,
      });
      tx.updateInvitation(orgId, inviteId, { status: "accepted", acceptedBy: actor.uid });
      tx.appendAudit({
        organizationId: orgId,
        action: "member.added",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "member", id: actor.uid },
        metadata: { role: invitation.role, invitedBy: invitation.createdBy },
      });
    });
    return { orgId };
  }

  // ---------- members ----------

  async changeRole(actor: Actor, input: unknown): Promise<void> {
    const { orgId, uid, role } = parse(changeRoleSchema, input);
    await this.store.runTransaction(async (tx) => {
      authorize(await tx.getMember(orgId, actor.uid), "members.manage");
      const target = await tx.getMember(orgId, uid);
      const admins = await tx.listAdmins(orgId);
      if (!target) throw new ServiceError("not-found", "Member not found.");
      if (target.role === role) return;
      assertKeepsAnAdmin(target, admins, role);

      tx.updateMemberRole(orgId, uid, role);
      tx.appendAudit({
        organizationId: orgId,
        action: "member.role_changed",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "member", id: uid },
        metadata: { from: target.role, to: role },
      });
    });
  }

  /** Admins may remove anyone; any member may remove themselves (leave). */
  async removeMember(actor: Actor, input: unknown): Promise<void> {
    const { orgId, uid } = parse(memberTargetSchema, input);
    await this.store.runTransaction(async (tx) => {
      const self = await tx.getMember(orgId, actor.uid);
      const target = uid === actor.uid ? self : await tx.getMember(orgId, uid);
      const admins = await tx.listAdmins(orgId);

      if (uid === actor.uid) {
        if (!self) throw new ServiceError("not-found", "You are not a member of this organization.");
      } else {
        authorize(self, "members.manage");
      }
      if (!target) throw new ServiceError("not-found", "Member not found.");
      assertKeepsAnAdmin(target, admins, null);

      tx.deleteMember(orgId, uid);
      tx.appendAudit({
        organizationId: orgId,
        action: "member.removed",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "member", id: uid },
        metadata: { role: target.role, self: uid === actor.uid },
      });
    });
  }
}

/** Prevents an organization from being left without any admin. */
function assertKeepsAnAdmin(target: MemberRecord, admins: MemberRecord[], newRole: Role | null): void {
  const losingAdmin = target.role === "admin" && newRole !== "admin";
  if (losingAdmin && admins.filter((a) => a.uid !== target.uid).length === 0) {
    throw new ServiceError(
      "conflict",
      "An organization needs at least one admin. Promote another member first.",
    );
  }
}
