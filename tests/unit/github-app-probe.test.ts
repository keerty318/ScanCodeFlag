// @vitest-environment node
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { probeGitHubApp, publicKeyFingerprint } from "@/lib/integrations/github/app-probe";
import { GITHUB_CALLBACK_CATEGORY_LABELS, GITHUB_CALLBACK_ERROR_CATEGORIES, GITHUB_CALLBACK_ERRORS } from "@/lib/integrations/github/callback-errors";

/** `check:env -- --probe-github` (read-only), with fetch mocked: no request leaves the test. */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = { appId: "1234", privateKey, apiUrl: "https://api.github.com", slug: "scancodeflag", clientId: "Iv1.app" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const github = (app: Response, installations: Response = json(200, [{ id: 175122081, account: { login: "Iniya75" }, suspended_at: null }])) => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    // Read-only: only GETs.
    expect(init?.method ?? "GET").toBe("GET");
    return path === "/app" ? app.clone() : installations.clone();
  });
  return fetchImpl as unknown as typeof fetch & typeof fetchImpl;
};

describe("probeGitHubApp", () => {
  it("confirms credentials GitHub accepts and lists the installations", async () => {
    const fetchImpl = github(json(200, { id: 1234, slug: "scancodeflag", client_id: "Iv1.app" }));
    const result = await probeGitHubApp(config, fetchImpl);
    expect(result).toMatchObject({ status: "ok", installations: [{ id: "175122081", account: "Iniya75", suspended: false }] });
    expect(result.message).toContain('GitHub accepts the App credentials for "scancodeflag"; 1 active installation(s): Iniya75 (175122081)');
    // Signed as the App (a JWT), never with a printed key.
    const auth = (fetchImpl.mock.calls[0]![1]!.headers as Record<string, string>).authorization;
    expect(auth).toMatch(/^Bearer eyJ/);
    expect(result.message).not.toContain(auth!.slice(7));
    expect(result.message).not.toMatch(/BEGIN|PRIVATE KEY/);
  });

  /** GitHub's answer depends on the JWT's issuer (App ID or client ID), like the real API. */
  const byIssuer = (answers: Record<string, Response>, date?: Date) =>
    vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const jwt = String((init!.headers as Record<string, string>).authorization).slice(7);
      const iss = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()).iss as string;
      const res = (answers[iss] ?? json(401, { message: "A JSON web token could not be decoded" })).clone();
      return date ? new Response(res.body, { status: res.status, headers: { date: date.toUTCString(), "content-type": "application/json" } }) : res;
    }) as unknown as typeof fetch;
  const NOW = new Date("2026-10-27T12:00:00Z");

  it("explains a key GitHub doesn't accept for this App (deleted, rotated or another App's), with GitHub's message", async () => {
    const result = await probeGitHubApp(config, byIssuer({}, NOW), NOW);
    expect(result.status).toBe("invalid");
    expect(result.message).toContain("HTTP 401: A JSON web token could not be decoded");
    expect(result.message).toContain("with GITHUB_APP_ID and with GITHUB_APP_CLIENT_ID as issuer");
    expect(result.message).toContain("deleted or rotated on GitHub, or belongs to another App");
    expect(result.message).toContain("The system clock is in sync with GitHub (+0 s), so time isn't the cause.");
  });

  it("names the configured key by its public fingerprint (as GitHub lists it), never the key", async () => {
    const result = await probeGitHubApp(config, byIssuer({}, NOW), NOW);
    const expected = `SHA256:${createHash("sha256").update(createPublicKey(privateKey).export({ type: "spki", format: "der" })).digest("base64")}`;
    expect(publicKeyFingerprint(privateKey)).toBe(expected);
    expect(result.message).toContain(`fingerprint is ${expected}`);
    expect(result.message).not.toMatch(/BEGIN|PRIVATE KEY/);
    expect(publicKeyFingerprint("not a key")).toBeNull();
  });

  it("tells a wrong GITHUB_APP_ID from a bad key: the same key works with the client ID as issuer", async () => {
    const result = await probeGitHubApp(config, byIssuer({ "Iv1.app": json(200, { id: 2222, slug: "scancodeflag", client_id: "Iv1.app" }) }, NOW), NOW);
    expect(result.status).toBe("invalid");
    expect(result.message).toContain("accepted the same private key with GITHUB_APP_CLIENT_ID: GITHUB_APP_ID is wrong");
    expect(result.message).toContain("set GITHUB_APP_ID=2222");
  });

  it("points at the system clock when it is far off GitHub's", async () => {
    const result = await probeGitHubApp(config, byIssuer({}, new Date(NOW.getTime() + 15 * 60_000)), NOW);
    expect(result.message).toContain("This machine's clock is 900 s behind GitHub's");
  });

  it("catches a wrong App id, slug or client id", async () => {
    expect((await probeGitHubApp(config, github(json(404, { message: "Not Found" })))).message).toContain("check GITHUB_APP_ID");
    const mismatched = await probeGitHubApp(config, github(json(200, { id: 999, slug: "other-app", client_id: "Iv1.other" })));
    expect(mismatched.status).toBe("invalid");
    expect(mismatched.message).toContain("App id 999, not GITHUB_APP_ID");
    expect(mismatched.message).toContain('slug is "other-app", but GITHUB_APP_SLUG is "scancodeflag"');
    expect(mismatched.message).toContain("GITHUB_APP_CLIENT_ID isn't this App's client id");
  });

  it("reports network failures, unexpected shapes, no installation and suspended ones", async () => {
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await probeGitHubApp(config, offline)).toMatchObject({ status: "invalid", message: expect.stringContaining("couldn't be reached (TypeError)") });
    expect(await probeGitHubApp(config, github(json(200, ["not", "an", "app"])))).toMatchObject({ status: "warning", message: expect.stringContaining("unexpected shape") });
    expect(await probeGitHubApp(config, github(json(200, { id: 1234, slug: "scancodeflag" }), json(200, [])))).toMatchObject({ status: "warning", message: expect.stringContaining("no active installation") });
    const suspended = await probeGitHubApp(config, github(json(200, { id: 1234, slug: "scancodeflag" }), json(200, [{ id: 1, account: { login: "a" }, suspended_at: "2026-01-01T00:00:00Z" }, { id: 2, account: { login: "b" }, suspended_at: null }])));
    expect(suspended.message).toContain("1 active installation(s): b (2); 1 suspended");
    const broken = await probeGitHubApp(config, github(json(200, { id: 1234, slug: "scancodeflag" }), json(401, { message: "Bad credentials" })));
    expect(broken).toMatchObject({ status: "warning", message: expect.stringContaining("listing installations failed") });
  });
});

describe("callback error messages", () => {
  it("every code has a category and an actionable message without placeholders", () => {
    for (const [code, message] of Object.entries(GITHUB_CALLBACK_ERRORS)) {
      const category = GITHUB_CALLBACK_ERROR_CATEGORIES[code as keyof typeof GITHUB_CALLBACK_ERRORS];
      expect(GITHUB_CALLBACK_CATEGORY_LABELS[category], code).toBeTruthy();
      expect(message.length, code).toBeGreaterThan(20);
    }
    expect(GITHUB_CALLBACK_ERRORS.failed).not.toBe("Connecting GitHub failed. Try again.");
    expect(GITHUB_CALLBACK_ERROR_CATEGORIES.app_credentials_rejected).toBe("configuration");
  });
});
