import { describe, expect, it } from "vitest";
import {
  PERMISSIONS,
  ROLES,
  hasPermission,
  isRole,
  minimumRoleFor,
  permissionsFor,
  roleAtLeast,
} from "@/domain/rbac/roles";

describe("rbac", () => {
  it("orders roles viewer < maintainer < admin", () => {
    expect(ROLES).toEqual(["viewer", "maintainer", "admin"]);
    expect(roleAtLeast("admin", "maintainer")).toBe(true);
    expect(roleAtLeast("maintainer", "viewer")).toBe(true);
    expect(roleAtLeast("viewer", "maintainer")).toBe(false);
    expect(roleAtLeast("maintainer", "admin")).toBe(false);
  });

  it("denies everything when there is no role", () => {
    for (const p of PERMISSIONS) {
      expect(hasPermission(null, p)).toBe(false);
      expect(hasPermission(undefined, p)).toBe(false);
    }
  });

  it("grants permissions monotonically with rank", () => {
    for (let i = 1; i < ROLES.length; i++) {
      expect(permissionsFor(ROLES[i]!)).toEqual(
        expect.arrayContaining(permissionsFor(ROLES[i - 1]!)),
      );
    }
  });

  it("gives viewers read access only", () => {
    for (const p of [
      "dashboard.read",
      "repositories.read",
      "findings.read",
      "evaluation.read",
    ] as const) {
      expect(hasPermission("viewer", p)).toBe(true);
    }
  });

  it("never lets viewers approve cleanup or create pull requests", () => {
    expect(hasPermission("viewer", "cleanup.approve")).toBe(false);
    expect(hasPermission("viewer", "pr.create")).toBe(false);
    expect(hasPermission("viewer", "scans.run")).toBe(false);
  });

  it("lets maintainers run scans, manage findings, approve cleanup and create PRs", () => {
    for (const p of ["scans.run", "findings.manage", "cleanup.approve", "pr.create"] as const) {
      expect(hasPermission("maintainer", p)).toBe(true);
    }
    expect(hasPermission("maintainer", "members.manage")).toBe(false);
    expect(hasPermission("maintainer", "org.manage")).toBe(false);
  });

  it("reserves settings, users, integrations and permissions for admins", () => {
    for (const p of [
      "org.manage",
      "members.manage",
      "integrations.manage",
      "audit.read",
    ] as const) {
      expect(hasPermission("admin", p)).toBe(true);
      expect(minimumRoleFor(p)).toBe("admin");
    }
  });

  it("validates role strings", () => {
    expect(isRole("maintainer")).toBe(true);
    expect(isRole("owner")).toBe(false);
    expect(isRole("developer")).toBe(false);
    expect(isRole(3)).toBe(false);
  });
});
