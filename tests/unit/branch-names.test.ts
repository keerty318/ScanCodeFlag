import { describe, expect, it } from "vitest";
import { branchSchema, isValidBranchName } from "@/domain/models/common";

describe("isValidBranchName (git check-ref-format --branch)", () => {
  it.each([
    "main",
    "feature/new-checkout",
    "release/2026.10",
    "users/ada/fix-1",
    "release/1.0+hotfix",
    "scancodeflag/cleanup-abc-1",
    "fix_#12",
    "ä-umlaut",
  ])("accepts %s", (name) => {
    expect(isValidBranchName(name)).toBe(true);
    expect(branchSchema.safeParse(name).success).toBe(true);
  });

  it.each([
    ["", "empty"],
    ["@", "a lone @"],
    ["a..b", ".."],
    ["../main", "path traversal"],
    ["/main", "leading slash"],
    ["main/", "trailing slash"],
    ["a//b", "empty segment"],
    ["feature/.hidden", "segment starting with ."],
    [".main", "leading ."],
    ["main.", "trailing ."],
    ["main.lock", ".lock"],
    ["feature/x.lock/y", "segment ending .lock"],
    ["-main", "leading -"],
    ["a b", "space"],
    ["a~1", "~"],
    ["a^2", "^"],
    ["a:b", ":"],
    ["a?b", "?"],
    ["a*b", "*"],
    ["a[b", "["],
    ["a\b", "backslash"],
    ["a@{1}", "@{"],
    ["a\u0007b", "control character"],
    ["a\u007fb", "DEL"],
    ["x".repeat(256), "too long"],
  ])("rejects %j (%s)", (name) => {
    expect(isValidBranchName(name)).toBe(false);
    expect(branchSchema.safeParse(name).success).toBe(false);
  });

  it("validates stored and provider names with the same rule", () => {
    // Previously the stored schema accepted names the provider refused (and vice versa).
    expect(branchSchema.parse("release/1.0+hotfix")).toBe("release/1.0+hotfix");
    expect(branchSchema.safeParse("a..b").success).toBe(false);
  });
});
