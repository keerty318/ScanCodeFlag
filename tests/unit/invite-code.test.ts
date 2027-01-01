import { describe, expect, it } from "vitest";
import {
  formatInviteCode,
  generateInviteToken,
  hashInviteToken,
  inviteUrl,
  parseInviteCode,
} from "@/domain/organizations/invite-code";
import { slugify } from "@/domain/organizations/schemas";

describe("invite codes", () => {
  it("generates unique 256-bit url-safe tokens", () => {
    const tokens = new Set(Array.from({ length: 50 }, generateInviteToken));
    expect(tokens.size).toBe(50);
    for (const t of tokens) expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("hashes tokens to stable sha-256 hex", async () => {
    expect(await hashInviteToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("round-trips codes and URLs", () => {
    const code = { orgId: "org_123", token: generateInviteToken() };
    expect(parseInviteCode(formatInviteCode(code))).toEqual(code);
    expect(parseInviteCode(inviteUrl("https://app.example", code))).toEqual(code);
    expect(parseInviteCode(`  ${formatInviteCode(code)}\n`)).toEqual(code);
  });

  it.each([
    "",
    "abc",
    "org.short",
    "a/b.x",
    `org.${"a".repeat(43)}.extra`,
    "https://x/?invite=bad",
  ])("rejects %j", (input) => expect(parseInviteCode(input)).toBeNull());
});

describe("slugify", () => {
  it("creates readable slugs", () => {
    expect(slugify("Acme Corp, Inc.")).toBe("acme-corp-inc");
    expect(slugify("Café Déjà")).toBe("cafe-deja");
    expect(slugify("!!")).toBe("org");
  });
});
