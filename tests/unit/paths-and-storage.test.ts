import { describe, expect, it } from "vitest";
import { assertSafeSegment, firestorePaths, storagePaths } from "@/lib/firebase/shared/paths";
import { STORAGE_LIMITS, checkUpload } from "@/lib/firebase/shared/storage-limits";

describe("firestore paths", () => {
  it("builds org-scoped paths", () => {
    expect(firestorePaths.member("org1", "u1")).toBe("organizations/org1/members/u1");
    expect(firestorePaths.auditLogs("org1")).toBe("organizations/org1/auditLogs");
    expect(firestorePaths.user("u1")).toBe("users/u1");
  });

  it.each(["", "a/b", "..", "org 1", "x".repeat(129)])("rejects unsafe segment %j", (bad) => {
    expect(() => assertSafeSegment(bad)).toThrow();
  });
});

describe("storage paths", () => {
  it("scopes files to an org area", () => {
    expect(storagePaths.orgFile("org1", "imports", "flags.json")).toBe(
      "organizations/org1/imports/flags.json",
    );
  });

  it.each(["../x.json", ".hidden", "a/b.json", "with space.json", "a..b"])(
    "rejects unsafe file name %j",
    (bad) => {
      expect(() => storagePaths.orgFile("org1", "imports", bad)).toThrow();
    },
  );
});

describe("checkUpload", () => {
  it("accepts allowed types within the size limit", () => {
    expect(checkUpload("imports", { size: 1024, type: "application/json" })).toEqual({ ok: true });
  });

  it("rejects empty, oversized and disallowed files", () => {
    expect(checkUpload("imports", { size: 0, type: "application/json" }).ok).toBe(false);
    expect(
      checkUpload("imports", {
        size: STORAGE_LIMITS.imports.maxBytes + 1,
        type: "application/json",
      }).ok,
    ).toBe(false);
    expect(checkUpload("avatar", { size: 10, type: "image/svg+xml" }).ok).toBe(false);
  });
});
