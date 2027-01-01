import type { Role } from "@/domain/rbac/roles";
import type { AuditEntryInput } from "@/domain/models";

/** The authenticated caller, as verified from the session cookie on the server. */
export interface Actor {
  uid: string;
  email: string | null;
  displayName: string | null;
}

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemberRecord {
  uid: string;
  organizationId: string;
  role: Role;
  email: string | null;
  displayName: string | null;
  joinedAt: Date;
  invitedBy: string | null;
}

export type InvitationStatus = "pending" | "accepted" | "revoked";

export interface InvitationRecord {
  id: string;
  organizationId: string;
  email: string;
  role: Role;
  status: InvitationStatus;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  acceptedBy: string | null;
}

export interface MembershipWithOrganization {
  membership: MemberRecord;
  organization: OrganizationRecord;
}

/**
 * A unit of work. Implementations must follow Firestore semantics: all reads
 * happen before any write, and writes commit atomically (or not at all) when
 * the callback resolves. Timestamps such as createdAt/joinedAt are set by the
 * store with server time.
 */
export interface OrgTransaction {
  getOrganization(orgId: string): Promise<OrganizationRecord | null>;
  getMember(orgId: string, uid: string): Promise<MemberRecord | null>;
  listAdmins(orgId: string): Promise<MemberRecord[]>;
  getInvitation(orgId: string, inviteId: string): Promise<InvitationRecord | null>;

  createOrganization(orgId: string, data: Pick<OrganizationRecord, "name" | "slug" | "createdBy">): void;
  updateOrganization(orgId: string, data: Pick<OrganizationRecord, "name" | "slug">): void;
  createMember(orgId: string, data: Omit<MemberRecord, "organizationId" | "joinedAt">): void;
  updateMemberRole(orgId: string, uid: string, role: Role): void;
  deleteMember(orgId: string, uid: string): void;
  createInvitation(
    orgId: string,
    inviteId: string,
    data: Pick<InvitationRecord, "email" | "role" | "createdBy" | "expiresAt">,
  ): void;
  updateInvitation(
    orgId: string,
    inviteId: string,
    data: Pick<InvitationRecord, "status" | "acceptedBy">,
  ): void;
  appendAudit(entry: AuditEntryInput): void;
}

export interface OrgStore {
  newOrganizationId(): string;
  runTransaction<T>(fn: (tx: OrgTransaction) => Promise<T>): Promise<T>;
  getOrganization(orgId: string): Promise<OrganizationRecord | null>;
  getOrganizations(orgIds: string[]): Promise<OrganizationRecord[]>;
  getMember(orgId: string, uid: string): Promise<MemberRecord | null>;
  listMembers(orgId: string): Promise<MemberRecord[]>;
  listMembershipsForUser(uid: string): Promise<MemberRecord[]>;
  listInvitations(orgId: string, status: InvitationStatus): Promise<InvitationRecord[]>;
}
