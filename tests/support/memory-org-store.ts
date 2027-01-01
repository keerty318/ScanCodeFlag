import { buildAuditDocument } from "@/domain/audit/audit-document";
import type { AuditLog } from "@/domain/models";
import type {
  InvitationRecord,
  MemberRecord,
  OrganizationRecord,
  OrgStore,
  OrgTransaction,
} from "@/domain/organizations/types";

/**
 * Test double for OrgStore. Mirrors Firestore transaction semantics closely
 * enough to catch real bugs: reads after the first write throw, and staged
 * writes apply only if the callback resolves.
 */
export class MemoryOrgStore implements OrgStore {
  orgs = new Map<string, OrganizationRecord>();
  members = new Map<string, MemberRecord>(); // key: orgId/uid
  invitations = new Map<string, InvitationRecord>(); // key: orgId/inviteId
  audit: AuditLog[] = [];
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  newOrganizationId() {
    return `org${++this.seq}`;
  }

  async getOrganization(orgId: string) {
    return this.orgs.get(orgId) ?? null;
  }
  async getOrganizations(ids: string[]) {
    return ids.flatMap((id) => (this.orgs.has(id) ? [this.orgs.get(id)!] : []));
  }
  async getMember(orgId: string, uid: string) {
    return this.members.get(`${orgId}/${uid}`) ?? null;
  }
  async listMembers(orgId: string) {
    return [...this.members.values()].filter((m) => m.organizationId === orgId);
  }
  async listMembershipsForUser(uid: string) {
    return [...this.members.values()].filter((m) => m.uid === uid);
  }
  async listInvitations(orgId: string, status: InvitationRecord["status"]) {
    return [...this.invitations.values()].filter((i) => i.organizationId === orgId && i.status === status);
  }

  async runTransaction<T>(fn: (tx: OrgTransaction) => Promise<T>): Promise<T> {
    const writes: (() => void)[] = [];
    let wrote = false;
    const read = <R>(value: R): R => {
      if (wrote) throw new Error("Firestore transactions require all reads before writes");
      return value;
    };
    const write = (op: () => void) => {
      wrote = true;
      writes.push(op);
    };
    const now = this.now();

    const tx: OrgTransaction = {
      getOrganization: async (orgId) => read(await this.getOrganization(orgId)),
      getMember: async (orgId, uid) => read(await this.getMember(orgId, uid)),
      listAdmins: async (orgId) => read((await this.listMembers(orgId)).filter((m) => m.role === "admin")),
      getInvitation: async (orgId, id) => read(this.invitations.get(`${orgId}/${id}`) ?? null),

      createOrganization: (orgId, data) =>
        write(() => {
          if (this.orgs.has(orgId)) throw new Error("ALREADY_EXISTS");
          this.orgs.set(orgId, { id: orgId, ...data, createdAt: now, updatedAt: now });
        }),
      updateOrganization: (orgId, data) =>
        write(() => this.orgs.set(orgId, { ...this.orgs.get(orgId)!, ...data, updatedAt: now })),
      createMember: (orgId, data) =>
        write(() => {
          const key = `${orgId}/${data.uid}`;
          if (this.members.has(key)) throw new Error("ALREADY_EXISTS");
          this.members.set(key, { ...data, organizationId: orgId, joinedAt: now });
        }),
      updateMemberRole: (orgId, uid, role) =>
        write(() => {
          const key = `${orgId}/${uid}`;
          this.members.set(key, { ...this.members.get(key)!, role });
        }),
      deleteMember: (orgId, uid) => write(() => this.members.delete(`${orgId}/${uid}`)),
      createInvitation: (orgId, id, data) =>
        write(() =>
          this.invitations.set(`${orgId}/${id}`, {
            id,
            organizationId: orgId,
            ...data,
            status: "pending",
            acceptedBy: null,
            createdAt: now,
          }),
        ),
      updateInvitation: (orgId, id, data) =>
        write(() => {
          const key = `${orgId}/${id}`;
          this.invitations.set(key, { ...this.invitations.get(key)!, ...data });
        }),
      appendAudit: (entry) => write(() => this.audit.push({ ...buildAuditDocument(entry), timestamp: now })),
    };

    const result = await fn(tx);
    for (const op of writes) op();
    return result;
  }
}
