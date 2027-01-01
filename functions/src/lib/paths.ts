/** Mirrors lib/firebase/shared/paths.ts in the web app. */
export const paths = {
  user: (uid: string) => `users/${uid}`,
  auditLogs: (orgId: string) => `organizations/${orgId}/auditLogs`,
} as const;
