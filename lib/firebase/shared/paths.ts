/**
 * Firestore and Storage path builders shared by client, server and tests.
 * Keep in sync with firebase/firestore.rules, firebase/storage.rules and
 * functions/src/paths.ts.
 */

const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/** Rejects empty, slash-containing or dot segments that could escape a scoped path. */
export function assertSafeSegment(value: string, label = "id"): string {
  if (!SEGMENT.test(value)) {
    throw new Error(`Invalid ${label}: must match ${SEGMENT.source}`);
  }
  return value;
}

export const COLLECTIONS = {
  users: "users",
  organizations: "organizations",
  members: "members",
  auditLogs: "auditLogs",
  invitations: "invitations",
} as const;

export const firestorePaths = {
  user: (uid: string) => `${COLLECTIONS.users}/${assertSafeSegment(uid, "uid")}`,
  organizations: () => COLLECTIONS.organizations,
  organization: (orgId: string) =>
    `${COLLECTIONS.organizations}/${assertSafeSegment(orgId, "orgId")}`,
  members: (orgId: string) => `${firestorePaths.organization(orgId)}/${COLLECTIONS.members}`,
  member: (orgId: string, uid: string) =>
    `${firestorePaths.members(orgId)}/${assertSafeSegment(uid, "uid")}`,
  auditLogs: (orgId: string) => `${firestorePaths.organization(orgId)}/${COLLECTIONS.auditLogs}`,
  invitations: (orgId: string) =>
    `${firestorePaths.organization(orgId)}/${COLLECTIONS.invitations}`,
  invitation: (orgId: string, inviteId: string) =>
    `${firestorePaths.invitations(orgId)}/${assertSafeSegment(inviteId, "inviteId")}`,
} as const;

/** Storage areas. Each has explicit size/type limits in storage.rules and STORAGE_LIMITS. */
export const STORAGE_AREAS = ["imports", "reports"] as const;
export type StorageArea = (typeof STORAGE_AREAS)[number];

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function assertSafeFileName(name: string): string {
  if (!FILE_NAME.test(name) || name.includes("..")) {
    throw new Error("Invalid file name: use letters, digits, '.', '_' or '-' (max 200 chars)");
  }
  return name;
}

export const storagePaths = {
  orgFile: (orgId: string, area: StorageArea, fileName: string) =>
    `organizations/${assertSafeSegment(orgId, "orgId")}/${area}/${assertSafeFileName(fileName)}`,
  userAvatar: (uid: string) => `users/${assertSafeSegment(uid, "uid")}/avatar`,
} as const;
