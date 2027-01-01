// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseServerEnv, parseServiceAccount, usingFirebaseEmulators } from "@/lib/env/server";

const key = {
  type: "service_account",
  project_id: "demo",
  client_email: "svc@demo.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
};

describe("parseServiceAccount", () => {
  it("accepts raw JSON and restores escaped newlines", () => {
    const sa = parseServiceAccount(JSON.stringify(key));
    expect(sa.projectId).toBe("demo");
    expect(sa.clientEmail).toBe(key.client_email);
    expect(sa.privateKey).toContain("\nabc\n");
  });

  it("accepts base64-encoded JSON", () => {
    const b64 = Buffer.from(JSON.stringify(key)).toString("base64");
    expect(parseServiceAccount(b64).projectId).toBe("demo");
  });

  it("rejects garbage without echoing the value", () => {
    expect(() => parseServiceAccount("{not json")).toThrow(/not valid JSON/);
    try {
      parseServiceAccount(JSON.stringify({ ...key, private_key: "secret-value" }));
    } catch (e) {
      expect((e as Error).message).toMatch(/private_key/);
      expect((e as Error).message).not.toContain("secret-value");
    }
  });
});

describe("parseServerEnv", () => {
  it("applies defaults", () => {
    expect(parseServerEnv({}).SESSION_COOKIE_MAX_AGE).toBe(5 * 24 * 60 * 60);
  });

  it("bounds the session lifetime to Firebase limits", () => {
    expect(() => parseServerEnv({ SESSION_COOKIE_MAX_AGE: "60" })).toThrow(
      /SESSION_COOKIE_MAX_AGE/,
    );
    expect(() => parseServerEnv({ SESSION_COOKIE_MAX_AGE: String(15 * 86400) })).toThrow();
    expect(parseServerEnv({ SESSION_COOKIE_MAX_AGE: "3600" }).SESSION_COOKIE_MAX_AGE).toBe(3600);
  });

  it("detects emulator mode", () => {
    expect(usingFirebaseEmulators(parseServerEnv({}))).toBe(false);
    expect(
      usingFirebaseEmulators(parseServerEnv({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" })),
    ).toBe(true);
  });
});
