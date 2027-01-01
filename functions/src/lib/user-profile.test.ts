import { describe, expect, it } from "vitest";
import { buildUserProfile } from "./user-profile.js";

describe("buildUserProfile", () => {
  it("normalises email and trims the display name", () => {
    expect(
      buildUserProfile({
        uid: "u1",
        email: "Ada@Example.COM",
        displayName: "  Ada Lovelace  ",
        photoURL: "https://lh3.googleusercontent.com/a/photo",
      }),
    ).toEqual({
      uid: "u1",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
      photoURL: "https://lh3.googleusercontent.com/a/photo",
    });
  });

  it("uses nulls for missing fields", () => {
    expect(buildUserProfile({ uid: "u2" })).toEqual({
      uid: "u2",
      email: null,
      displayName: null,
      photoURL: null,
    });
  });

  it("drops non-https photo URLs and blank names", () => {
    const profile = buildUserProfile({ uid: "u3", displayName: "   ", photoURL: "javascript:alert(1)" });
    expect(profile.displayName).toBeNull();
    expect(profile.photoURL).toBeNull();
  });

  it("caps the display name at 120 characters", () => {
    expect(buildUserProfile({ uid: "u4", displayName: "x".repeat(300) }).displayName).toHaveLength(120);
  });
});
