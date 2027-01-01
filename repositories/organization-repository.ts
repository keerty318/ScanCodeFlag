"use client";

import {
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  type Firestore,
} from "firebase/firestore";
import {
  membershipSchema,
  organizationSchema,
  type Membership,
  type Organization,
  type WithId,
} from "@/domain/models";
import { getDb } from "@/lib/firebase/client/app";
import { zodConverter } from "@/lib/firebase/client/converters";
import { COLLECTIONS, firestorePaths } from "@/lib/firebase/shared/paths";

const orgConverter = zodConverter(organizationSchema);
const memberConverter = zodConverter(membershipSchema);

/**
 * Read access to organizations. Organization and membership writes happen in
 * Cloud Functions so they are always paired with an audit log entry.
 */
export interface OrganizationRepository {
  get(orgId: string): Promise<WithId<Organization> | null>;
  getMembership(orgId: string, uid: string): Promise<WithId<Membership> | null>;
  /** All memberships for a user across organizations (collection-group query). */
  listMembershipsForUser(uid: string): Promise<WithId<Membership>[]>;
}

export function createOrganizationRepository(
  db: () => Firestore = getDb,
): OrganizationRepository {
  return {
    async get(orgId) {
      const snapshot = await getDoc(
        doc(db(), firestorePaths.organization(orgId)).withConverter(orgConverter),
      );
      return snapshot.exists() ? snapshot.data() : null;
    },
    async getMembership(orgId, uid) {
      const snapshot = await getDoc(
        doc(db(), firestorePaths.member(orgId, uid)).withConverter(memberConverter),
      );
      return snapshot.exists() ? snapshot.data() : null;
    },
    async listMembershipsForUser(uid) {
      const snapshot = await getDocs(
        query(collectionGroup(db(), COLLECTIONS.members), where("uid", "==", uid)).withConverter(
          memberConverter,
        ),
      );
      return snapshot.docs.map((d) => d.data());
    },
  };
}
