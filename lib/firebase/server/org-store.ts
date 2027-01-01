import "server-only";
import { buildAuditDocument } from "@/domain/audit/audit-document";
import {
  FieldValue,
  Timestamp,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import type { z } from "zod";
import type {
  InvitationRecord,
  MemberRecord,
  OrganizationRecord,
  OrgStore,
  OrgTransaction,
} from "@/domain/organizations/types";
import {
  invitationSchema,
  membershipSchema,
  organizationSchema,
} from "@/domain/models";
import { getAdminDb } from "@/lib/firebase/server/admin";
import { COLLECTIONS, firestorePaths } from "@/lib/firebase/shared/paths";

/** Firestore (Admin SDK) implementation of OrgStore. */

function parseDoc<S extends z.ZodType>(schema: S, snap: DocumentSnapshot): z.output<S> | null {
  if (!snap.exists) return null;
  const result = schema.safeParse(snap.data());
  if (!result.success) {
    throw new Error(`Malformed document at ${snap.ref.path}: ${result.error.issues[0]?.message}`);
  }
  return result.data;
}

const toOrg = (snap: DocumentSnapshot): OrganizationRecord | null => {
  const data = parseDoc(organizationSchema, snap);
  return data && { id: snap.id, ...data };
};
const toMember = (snap: DocumentSnapshot): MemberRecord | null => parseDoc(membershipSchema, snap);
const toInvitation = (snap: DocumentSnapshot): InvitationRecord | null => {
  const data = parseDoc(invitationSchema, snap);
  return data && { id: snap.id, ...data };
};

const nonNull = <T>(v: T | null): v is T => v !== null;

export function createAdminOrgStore(db: Firestore = getAdminDb()): OrgStore {
  const ref = (path: string) => db.doc(path);

  function transaction(tx: Transaction): OrgTransaction {
    return {
      getOrganization: async (orgId) => toOrg(await tx.get(ref(firestorePaths.organization(orgId)))),
      getMember: async (orgId, uid) => toMember(await tx.get(ref(firestorePaths.member(orgId, uid)))),
      listAdmins: async (orgId) =>
        (await tx.get(db.collection(firestorePaths.members(orgId)).where("role", "==", "admin"))).docs
          .map(toMember)
          .filter(nonNull),
      getInvitation: async (orgId, inviteId) =>
        toInvitation(await tx.get(ref(firestorePaths.invitation(orgId, inviteId)))),

      createOrganization: (orgId, data) => {
        tx.create(ref(firestorePaths.organization(orgId)), {
          ...data,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      },
      updateOrganization: (orgId, data) => {
        tx.update(ref(firestorePaths.organization(orgId)), {
          ...data,
          updatedAt: FieldValue.serverTimestamp(),
        });
      },
      createMember: (orgId, data) => {
        tx.create(ref(firestorePaths.member(orgId, data.uid)), {
          ...data,
          organizationId: orgId,
          joinedAt: FieldValue.serverTimestamp(),
        });
      },
      updateMemberRole: (orgId, uid, role) => {
        tx.update(ref(firestorePaths.member(orgId, uid)), { role });
      },
      deleteMember: (orgId, uid) => {
        tx.delete(ref(firestorePaths.member(orgId, uid)));
      },
      createInvitation: (orgId, inviteId, data) => {
        tx.create(ref(firestorePaths.invitation(orgId, inviteId)), {
          ...data,
          organizationId: orgId,
          status: "pending",
          acceptedBy: null,
          expiresAt: Timestamp.fromDate(data.expiresAt),
          createdAt: FieldValue.serverTimestamp(),
        });
      },
      updateInvitation: (orgId, inviteId, data) => {
        tx.update(ref(firestorePaths.invitation(orgId, inviteId)), {
          ...data,
          updatedAt: FieldValue.serverTimestamp(),
        });
      },
      appendAudit: (input) => {
        const entry = buildAuditDocument(input);
        tx.create(db.collection(firestorePaths.auditLogs(entry.organizationId)).doc(), {
          ...entry,
          timestamp: FieldValue.serverTimestamp(),
        });
      },
    };
  }

  return {
    newOrganizationId: () => db.collection(COLLECTIONS.organizations).doc().id,
    runTransaction: (fn) => db.runTransaction((tx) => fn(transaction(tx))),

    getOrganization: async (orgId) => toOrg(await ref(firestorePaths.organization(orgId)).get()),
    getOrganizations: async (orgIds) => {
      if (!orgIds.length) return [];
      const snaps = await db.getAll(...orgIds.map((id) => ref(firestorePaths.organization(id))));
      return snaps.map(toOrg).filter(nonNull);
    },
    getMember: async (orgId, uid) => toMember(await ref(firestorePaths.member(orgId, uid)).get()),
    listMembers: async (orgId) =>
      (await db.collection(firestorePaths.members(orgId)).get()).docs.map(toMember).filter(nonNull),
    listMembershipsForUser: async (uid) =>
      (await db.collectionGroup(COLLECTIONS.members).where("uid", "==", uid).get()).docs
        .map(toMember)
        .filter(nonNull),
    listInvitations: async (orgId, status) =>
      (await db.collection(firestorePaths.invitations(orgId)).where("status", "==", status).get()).docs
        .map(toInvitation)
        .filter(nonNull),
  };
}
