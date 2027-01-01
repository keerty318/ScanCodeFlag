import { describe, expect, it } from "vitest";
import { buildProfileFields, syncUserProfile } from "@/domain/organizations/user-profile";
import { MemoryDataStore } from "../support/memory-data-store";

const ada = {
  uid: "uidAda123",
  email: " Ada@Example.com ",
  displayName: " Ada Lovelace ",
  photoURL: "https://lh3.example.com/a.png",
};

describe("buildProfileFields", () => {
  it("normalises identity claims", () => {
    expect(buildProfileFields(ada)).toEqual({
      uid: "uidAda123",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
      photoURL: "https://lh3.example.com/a.png",
    });
  });

  it("drops non-https photo URLs and empty names", () => {
    expect(
      buildProfileFields({
        uid: "u1",
        email: null,
        displayName: "  ",
        photoURL: "javascript:alert(1)",
      }),
    ).toEqual({
      uid: "u1",
      email: null,
      displayName: null,
      photoURL: null,
    });
  });
});

describe("syncUserProfile", () => {
  it("creates users/{uid} with server timestamps and no secrets", async () => {
    const store = new MemoryDataStore();
    expect(await syncUserProfile(store, ada)).toBe("created");
    const raw = store.docs.get("users/uidAda123")!;
    expect(raw).toMatchObject({
      uid: "uidAda123",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
    });
    expect(raw.createdAt).toBeInstanceOf(Date);
    expect(raw.updatedAt).toBeInstanceOf(Date);
    expect(Object.keys(raw).sort()).toEqual([
      "createdAt",
      "displayName",
      "email",
      "photoURL",
      "uid",
      "updatedAt",
    ]);
  });

  it("is idempotent: signing in again does not duplicate or rewrite the profile", async () => {
    const store = new MemoryDataStore();
    await syncUserProfile(store, ada);
    expect(await syncUserProfile(store, ada)).toBe("unchanged");
    expect(store.commits.at(-1)).toEqual({ kind: "transaction", writes: 0 });
    expect([...store.docs.keys()].filter((k) => k.startsWith("users/"))).toEqual([
      "users/uidAda123",
    ]);
  });

  it("keeps a chosen display name and photo, follows the provider's email, fills gaps", async () => {
    const store = new MemoryDataStore();
    await syncUserProfile(store, {
      uid: "u2",
      email: "old@example.com",
      displayName: "Chosen Name",
      photoURL: null,
    });
    expect(
      await syncUserProfile(store, {
        uid: "u2",
        email: "new@example.com",
        displayName: "Google Name",
        photoURL: "https://x.example/p.png",
      }),
    ).toBe("updated");
    expect(store.docs.get("users/u2")).toMatchObject({
      email: "new@example.com",
      displayName: "Chosen Name",
      photoURL: "https://x.example/p.png",
    });
  });
});
