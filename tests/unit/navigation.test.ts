import { describe, expect, it } from "vitest";
import {
  ALL_NAV_ITEMS,
  findNavItem,
  getNavItem,
  isNavItemActive,
  navGroupsForRole,
} from "@/lib/navigation";

describe("navigation", () => {
  it("has unique hrefs", () => {
    const hrefs = ALL_NAV_ITEMS.map((i) => i.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("has no demo mode entry (the app shows real repository data only)", () => {
    expect(ALL_NAV_ITEMS.map((i) => i.href)).not.toContain("/demo");
    expect(ALL_NAV_ITEMS.some((i) => /demo/i.test(`${i.title} ${i.description}`))).toBe(false);
  });

  it("matches exact and nested routes but not lookalike prefixes", () => {
    expect(findNavItem("/flags")?.title).toBe("Flags");
    expect(findNavItem("/flags/abc123")?.title).toBe("Flags");
    expect(findNavItem("/flagship")).toBeUndefined();
    expect(findNavItem("/")).toBeUndefined();
  });

  it("marks only the owning item active", () => {
    const scans = getNavItem("/scans");
    expect(isNavItemActive(scans, "/scans/42")).toBe(true);
    expect(isNavItemActive(scans, "/settings")).toBe(false);
  });

  const visible = (role: Parameters<typeof navGroupsForRole>[0]) =>
    navGroupsForRole(role).flatMap((g) => g.items.map((i) => i.href));

  it("shows viewers dashboards, repositories, scans, findings and evaluation, not maintainer tools", () => {
    const v = visible("viewer");
    expect(v).toEqual(
      expect.arrayContaining(["/dashboard", "/repositories", "/scans", "/findings", "/evaluation"]),
    );
    for (const hidden of ["/imports", "/pull-requests", "/audit-log"]) {
      expect(v).not.toContain(hidden);
    }
  });

  it("adds imports and pull requests for maintainers, audit log for admins", () => {
    expect(visible("maintainer")).toEqual(expect.arrayContaining(["/imports", "/pull-requests"]));
    expect(visible("maintainer")).not.toContain("/audit-log");
    expect(visible("admin")).toContain("/audit-log");
  });

  it("drops groups that become empty", () => {
    for (const group of navGroupsForRole("viewer")) {
      expect(group.items.length).toBeGreaterThan(0);
    }
  });

  it("throws for unregistered routes", () => {
    expect(() => getNavItem("/nope")).toThrow(/Unknown navigation route/);
  });
});
