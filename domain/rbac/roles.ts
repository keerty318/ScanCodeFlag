/**
 * Organization roles and permissions. This module is the single source of
 * truth for the frontend and server; firebase/firestore.rules and
 * firebase/storage.rules mirror the same hierarchy, and tests/unit/rbac.test.ts
 * guards it.
 *
 * Roles are hierarchical: each role has every permission of the roles below it.
 *   viewer     – read dashboards, repositories, scans, flags, findings, evaluation
 *   maintainer – run scans, triage findings, curate flags, approve cleanups, create PRs
 *   admin      – organization settings, members, roles, integrations, audit log
 */

export const ROLES = ["viewer", "maintainer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  viewer: "Viewer",
  maintainer: "Maintainer",
  admin: "Admin",
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  viewer: "Can view dashboards, repositories, flags, findings and evaluation results.",
  maintainer: "Can also run scans, triage findings, approve cleanups and create pull requests.",
  admin: "Full access, including organization settings, members, roles and integrations.",
};

export const PERMISSIONS = [
  // viewer
  "org.read",
  "dashboard.read",
  "repositories.read",
  "flags.read",
  "findings.read",
  "evaluation.read",
  "scans.read",
  // maintainer
  "scans.run",
  "findings.manage",
  "flags.manage",
  "imports.manage",
  "repositories.import",
  "cleanup.approve",
  "patches.generate",
  "pr.create",
  "pr.merge",
  // admin
  "org.manage",
  "members.manage",
  "integrations.manage",
  "audit.read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_RANK: Record<Role, number> = {
  viewer: 0,
  maintainer: 1,
  admin: 2,
};

/** Minimum role required for each permission. */
const PERMISSION_MIN_ROLE: Record<Permission, Role> = {
  "org.read": "viewer",
  "dashboard.read": "viewer",
  "repositories.read": "viewer",
  "flags.read": "viewer",
  "findings.read": "viewer",
  "evaluation.read": "viewer",
  "scans.read": "viewer",
  "scans.run": "maintainer",
  "findings.manage": "maintainer",
  "flags.manage": "maintainer",
  "imports.manage": "maintainer",
  // With the person's own GitHub authorization, through the organization's App installation.
  "repositories.import": "maintainer",
  "cleanup.approve": "maintainer",
  "patches.generate": "maintainer",
  "pr.create": "maintainer",
  // Merging is also gated by GitHub: branch protection, required reviews and checks apply.
  "pr.merge": "maintainer",
  "org.manage": "admin",
  "members.manage": "admin",
  "integrations.manage": "admin",
  "audit.read": "admin",
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function roleAtLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export function hasPermission(role: Role | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return roleAtLeast(role, PERMISSION_MIN_ROLE[permission]);
}

export function permissionsFor(role: Role): Permission[] {
  return PERMISSIONS.filter((p) => hasPermission(role, p));
}

export function minimumRoleFor(permission: Permission): Role {
  return PERMISSION_MIN_ROLE[permission];
}
