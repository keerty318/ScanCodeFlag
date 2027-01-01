import { describe, expect, it } from "vitest";
import { auditEntryInputSchema, membershipSchema, userProfileSchema } from "@/domain/models";

const ts = (iso: string) => ({ toDate: () => new Date(iso) });

describe("firestore schemas", () => {
  it("parses timestamps from any SDK into Dates", () => {
    const profile = userProfileSchema.parse({
      uid: "u1",
      email: "a@b.co",
      displayName: null,
      photoURL: null,
      createdAt: ts("2026-01-01T00:00:00Z"),
      updatedAt: ts("2026-01-02T00:00:00Z"),
    });
    expect(profile.createdAt).toBeInstanceOf(Date);
    expect(profile.updatedAt.toISOString()).toBe("2026-01-02T00:00:00.000Z");
  });

  it("rejects plain strings as timestamps", () => {
    expect(
      userProfileSchema.safeParse({
        uid: "u1",
        email: null,
        displayName: null,
        photoURL: null,
        createdAt: "2026-01-01",
        updatedAt: ts("2026-01-01T00:00:00Z"),
      }).success,
    ).toBe(false);
  });

  it("rejects unknown roles", () => {
    expect(
      membershipSchema.safeParse({
        uid: "u1",
        organizationId: "o1",
        role: "superadmin",
        email: null,
        displayName: null,
        joinedAt: ts("2026-01-01T00:00:00Z"),
      }).success,
    ).toBe(false);
  });

  it("defaults optional audit fields and restricts actions", () => {
    const entry = auditEntryInputSchema.parse({
      organizationId: "o1",
      action: "member.role_changed",
      actorUid: "u1",
    });
    expect(entry).toMatchObject({ actorEmail: null, target: null, metadata: {} });
    expect(
      auditEntryInputSchema.safeParse({ organizationId: "o1", action: "made.up", actorUid: "u1" })
        .success,
    ).toBe(false);
  });
});
