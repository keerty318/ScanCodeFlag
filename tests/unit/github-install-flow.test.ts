// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ProviderAuthError } from "@/domain/integrations/repository-provider";
import {
  accountHintMismatch,
  findGitHubAccountId,
  installUrl,
  signInstallState,
  userCanAccessInstallation,
  verifyInstallationAccess,
  verifyInstallState,
} from "@/lib/integrations/github/install-flow";
import { mockGitHub } from "../support/mock-github";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-03-01T12:00:00Z");

describe("install state", () => {
  it("round-trips organization and user, with a random nonce", () => {
    const a = signInstallState(SECRET, { organizationId: "orgA", uid: "alice" }, NOW);
    const b = signInstallState(SECRET, { organizationId: "orgA", uid: "alice" }, NOW);
    expect(a).not.toBe(b);
    expect(verifyInstallState(SECRET, a, NOW)).toMatchObject({
      organizationId: "orgA",
      uid: "alice",
    });
  });

  it("rejects tampering, the wrong secret, expiry and garbage", () => {
    const token = signInstallState(SECRET, { organizationId: "orgA", uid: "alice" }, NOW);
    const [body, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        organizationId: "orgB",
        uid: "alice",
        nonce: "x".repeat(16),
        exp: NOW.getTime() + 1e6,
      }),
    ).toString("base64url");
    expect(verifyInstallState(SECRET, `${forged}.${sig}`, NOW)).toBeNull();
    expect(verifyInstallState("t".repeat(40), token, NOW)).toBeNull();
    expect(verifyInstallState(SECRET, token, new Date(NOW.getTime() + 11 * 60 * 1000))).toBeNull();
    expect(verifyInstallState(SECRET, `${body}`, NOW)).toBeNull();
    expect(verifyInstallState(SECRET, "a.b.c", NOW)).toBeNull();
  });

  it("builds the GitHub install URL with the state", () => {
    const url = new URL(installUrl("https://github.com", "ffm-app", "st.ate"));
    expect(url.pathname).toBe("/apps/ffm-app/installations/new");
    expect(url.searchParams.get("state")).toBe("st.ate");
  });
});

describe("userCanAccessInstallation", () => {
  const options = (fetchImpl: typeof fetch) => ({
    webUrl: "https://github.com",
    apiUrl: "https://api.github.com",
    clientId: "Iv1.abc",
    clientSecret: "shh",
    fetchImpl,
  });

  it("exchanges the code and finds the installation across pages", async () => {
    const gh = mockGitHub({
      "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_user" } },
      "GET /user/installations": (c) =>
        c.query.get("page") === "1"
          ? {
              body: { installations: [{ id: 1 }] },
              headers: { link: '<https://api.github.com/user/installations?page=2>; rel="next"' },
            }
          : { body: { installations: [{ id: 42 }] } },
      "GET /user": { body: { id: 5001, login: "octo-dev" } },
    });
    expect(await userCanAccessInstallation(options(gh.fetchImpl), "code123", "42")).toBe(true);
    expect(gh.calls[0]!.body).toEqual({
      client_id: "Iv1.abc",
      client_secret: "shh",
      code: "code123",
    });
    expect(gh.callsTo("GET /user/installations")[0]!.headers.authorization).toBe("Bearer ghu_user");
  });

  it("returns the authorizing GitHub user (not the installation account) once access is confirmed", async () => {
    const gh = mockGitHub({
      "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_user" } },
      "GET /user/installations": { body: { installations: [{ id: 42 }] } },
      "GET /user": { body: { id: 5001, login: "octo-dev" } },
    });
    // The token is returned separately for the encrypted selection session; callers store only the identity.
    expect(await verifyInstallationAccess(options(gh.fetchImpl), "code", "42")).toEqual({
      githubUserId: "5001",
      githubLogin: "octo-dev",
      accessToken: "ghu_user",
    });
    expect(gh.callsTo("GET /user")[0]!.headers.authorization).toBe("Bearer ghu_user");
  });

  it("doesn't look up the user when they can't access the installation", async () => {
    const gh = mockGitHub({
      "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_user" } },
      "GET /user/installations": { body: { installations: [{ id: 7 }] } },
      "GET /user": { body: { id: 5001, login: "octo-dev" } },
    });
    expect(await verifyInstallationAccess(options(gh.fetchImpl), "code", "42")).toBeNull();
    expect(gh.callsTo("GET /user")).toHaveLength(0);
  });

  it("returns false when the user can't access the installation", async () => {
    const gh = mockGitHub({
      "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_user" } },
      "GET /user/installations": { body: { installations: [{ id: 7 }] } },
    });
    expect(await userCanAccessInstallation(options(gh.fetchImpl), "code", "42")).toBe(false);
  });

  it("rejects invalid or expired codes", async () => {
    const gh = mockGitHub({
      "POST https://github.com/login/oauth/access_token": {
        body: { error: "bad_verification_code" },
      },
    });
    await expect(
      userCanAccessInstallation(options(gh.fetchImpl), "old", "42"),
    ).rejects.toBeInstanceOf(ProviderAuthError);
  });
});

describe("account hint (pre-selection only)", () => {
  it("only flags a mismatch when a typed name matches neither account (case-insensitive)", () => {
    expect(accountHintMismatch(undefined, "acme")).toBe(false);
    expect(accountHintMismatch("ACME", "acme", "ada")).toBe(false);
    expect(accountHintMismatch("ada", "acme", "Ada")).toBe(false);
    expect(accountHintMismatch("bob", "acme", null)).toBe(true);
  });

  const respond = (status: number, body: unknown = {}) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("adds suggested_target_id only when given", () => {
    expect(new URL(installUrl("https://github.com", "app", "s", 42)).searchParams.get("suggested_target_id")).toBe("42");
    expect(new URL(installUrl("https://github.com", "app", "s")).searchParams.has("suggested_target_id")).toBe(false);
  });

  it("resolves a login to its id, reports unknown accounts, and tolerates GitHub being unavailable", async () => {
    let requested = "";
    const ok = (async (url: string) => {
      requested = url;
      return new Response(JSON.stringify({ id: 4242, login: "octo-org" }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await findGitHubAccountId("https://api.github.com", "octo-org", ok)).toBe(4242);
    expect(requested).toBe("https://api.github.com/users/octo-org");
    expect(await findGitHubAccountId("https://api.github.com", "ghost", respond(404))).toBe("not_found");
    expect(await findGitHubAccountId("https://api.github.com", "octo", respond(403))).toBeNull();
    expect(await findGitHubAccountId("https://api.github.com", "octo", respond(200, { id: "x" }))).toBeNull();
    const down = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    expect(await findGitHubAccountId("https://api.github.com", "octo", down)).toBeNull();
  });

  it("never sends a malformed name to GitHub", async () => {
    let called = false;
    const spy = (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch;
    expect(await findGitHubAccountId("https://api.github.com", "../orgs/x", spy)).toBe("not_found");
    expect(called).toBe(false);
  });
});
