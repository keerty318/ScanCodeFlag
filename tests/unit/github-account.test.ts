// @vitest-environment node
import { describe, expect, it } from "vitest";
import { accountMatch, parseGitHubAccountInput } from "@/domain/integrations/github-account";
import { GITHUB_SESSION_TTL_MS, openGitHubSession, sealGitHubSession, sessionCookieOptions } from "@/lib/integrations/github/user-session";

/** The typed GitHub username or email (identifies, never authenticates), and the encrypted selection session. */

describe("GitHub username or email input", () => {
  it("rejects empty and invalid input with clear messages", () => {
    expect(parseGitHubAccountInput("")).toEqual({ ok: false, error: "Enter your GitHub username or email." });
    expect(parseGitHubAccountInput("   ")).toEqual({ ok: false, error: "Enter your GitHub username or email." });
    expect(parseGitHubAccountInput(undefined)).toMatchObject({ ok: false });
    for (const bad of ["-octocat", "octo--cat", "octocat-", "a".repeat(40), "octo cat", "../users", "<script>"]) {
      expect(parseGitHubAccountInput(bad), bad).toMatchObject({ ok: false, error: expect.stringContaining("GitHub usernames use letters") });
    }
    for (const bad of ["ada@", "ada@acme", "a b@acme.dev", "@@acme.dev"]) {
      expect(parseGitHubAccountInput(bad), bad).toMatchObject({ ok: false });
    }
    expect(parseGitHubAccountInput("ada@acme")).toEqual({ ok: false, error: "That isn't a valid email address." });
    expect(parseGitHubAccountInput(`${"a".repeat(250)}@x.io`)).toMatchObject({ ok: false, error: expect.stringContaining("too long") });
  });

  it("accepts usernames (optionally with @) and emails, normalising emails", () => {
    expect(parseGitHubAccountInput(" octo-cat ")).toEqual({ ok: true, value: { kind: "username", login: "octo-cat" } });
    expect(parseGitHubAccountInput("@octocat")).toEqual({ ok: true, value: { kind: "username", login: "octocat" } });
    expect(parseGitHubAccountInput("Ada@Acme.dev")).toEqual({ ok: true, value: { kind: "email", email: "ada@acme.dev" } });
  });

  it("compares the typed name with the authenticated account, and never treats an email it can't see as a match", () => {
    const ada = { login: "ada-gh", emailHashes: ["h-ada"] };
    expect(accountMatch(null, ada)).toBe("none");
    expect(accountMatch({ kind: "username", login: "ADA-GH" }, ada)).toBe("match");
    expect(accountMatch({ kind: "username", login: "oscar-gh" }, ada)).toBe("mismatch");
    expect(accountMatch({ kind: "email_sha256", hash: "h-ada" }, ada)).toBe("match");
    expect(accountMatch({ kind: "email_sha256", hash: "h-other" }, ada)).toBe("mismatch");
    expect(accountMatch({ kind: "email_sha256", hash: "h-ada" }, { login: "ada-gh", emailHashes: null })).toBe("unverified");
  });
});

describe("encrypted GitHub selection session", () => {
  const SECRET = "s".repeat(64);
  const NOW = new Date("2026-10-27T12:00:00Z");
  const session = { token: "ghu_SECRET-user-token-0123456789", githubUserId: "5001", githubLogin: "ada-gh", uid: "ada", organizationId: "org-ada", installationId: "111", match: "match" as const };
  const who = { uid: "ada", organizationId: "org-ada" };

  it("round-trips for the same user and organization, and never exposes the token", () => {
    const sealed = sealGitHubSession(SECRET, session, NOW);
    expect(sealed).not.toContain("ghu_");
    expect(Buffer.from(sealed.replace(/\./g, ""), "base64url").toString("latin1")).not.toContain("ghu_");
    expect(openGitHubSession(SECRET, sealed, who, NOW)).toMatchObject({ ...session, v: 1, exp: NOW.getTime() + GITHUB_SESSION_TTL_MS });
  });

  it("refuses another user, another organization, expiry, tampering, another key and garbage", () => {
    const sealed = sealGitHubSession(SECRET, session, NOW);
    expect(openGitHubSession(SECRET, sealed, { uid: "oscar", organizationId: "org-ada" }, NOW)).toBeNull();
    expect(openGitHubSession(SECRET, sealed, { uid: "ada", organizationId: "org-oscar" }, NOW)).toBeNull();
    expect(openGitHubSession(SECRET, sealed, who, new Date(NOW.getTime() + GITHUB_SESSION_TTL_MS + 1))).toBeNull();
    const [iv, tag, body] = sealed.split(".");
    const flipped = Buffer.from(body!, "base64url");
    flipped[0] = flipped[0]! ^ 1;
    expect(openGitHubSession(SECRET, `${iv}.${tag}.${flipped.toString("base64url")}`, who, NOW)).toBeNull();
    expect(openGitHubSession("t".repeat(64), sealed, who, NOW)).toBeNull();
    for (const junk of [undefined, "", "a.b", "a.b.c", `${iv}.${tag}`]) expect(openGitHubSession(SECRET, junk, who, NOW)).toBeNull();
  });

  it("is an httpOnly, SameSite=Lax cookie for 15 minutes (Secure on HTTPS)", () => {
    expect(sessionCookieOptions(true)).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 900 });
    expect(sessionCookieOptions(false).secure).toBe(false);
  });
});
