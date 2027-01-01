// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseServerEnv } from "@/lib/env/server";
import { buildAdminOptions } from "@/lib/firebase/server/admin";

// Throwaway key generated per run: cert() parses the PEM, so it must be real.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = JSON.stringify({
  project_id: "demo",
  client_email: "svc@demo.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

describe("buildAdminOptions", () => {
  it("needs a project id", () => {
    expect(() => buildAdminOptions(parseServerEnv({}))).toThrow(/FIREBASE_PROJECT_ID/);
  });

  it("uses no credentials against the emulators", () => {
    const options = buildAdminOptions(
      parseServerEnv({
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-x",
        FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
        FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
        FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199",
        FIREBASE_SERVICE_ACCOUNT_KEY: key,
      }),
    );
    expect(options).toEqual({ projectId: "demo-x", storageBucket: undefined });
  });

  it("refuses a browser on the emulators with a server on the real project", () => {
    expect(() =>
      buildAdminOptions(
        parseServerEnv({
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "prod",
          NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
          FIREBASE_SERVICE_ACCOUNT_KEY: key,
        }),
      ),
    ).toThrow(/NEXT_PUBLIC_USE_FIREBASE_EMULATORS.*emulator hosts/);
  });

  it("refuses a partial emulator setup (e.g. Firestore emulated, Storage real when the report cache uses it)", () => {
    expect(() =>
      buildAdminOptions(
        parseServerEnv({
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-x",
          FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
          FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
          REPORT_STORAGE: "firebase",
        }),
      ),
    ).toThrow(/FIREBASE_STORAGE_EMULATOR_HOST/);
    expect(() =>
      buildAdminOptions(parseServerEnv({ NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-x", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" })),
    ).toThrow(/FIREBASE_AUTH_EMULATOR_HOST/);
  });

  it("doesn't need the Storage emulator when nothing uses Storage (the default, Firebase Spark)", () => {
    expect(
      buildAdminOptions(
        parseServerEnv({
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-x",
          NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
          FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
          FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
        }),
      ),
    ).toEqual({ projectId: "demo-x", storageBucket: undefined });
  });

  it("accepts the full emulator setup used by npm run dev:emulators", () => {
    expect(
      buildAdminOptions(
        parseServerEnv({
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-x",
          NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
          FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
          FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
          FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199",
        }),
      ),
    ).toEqual({ projectId: "demo-x", storageBucket: undefined });
  });

  it("prefers FIREBASE_PROJECT_ID and attaches a credential in production", () => {
    const options = buildAdminOptions(
      parseServerEnv({
        FIREBASE_PROJECT_ID: "prod",
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: "other",
        NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "prod.firebasestorage.app",
        FIREBASE_SERVICE_ACCOUNT_KEY: key,
      }),
    );
    expect(options.projectId).toBe("prod");
    expect(options.storageBucket).toBe("prod.firebasestorage.app");
    expect(options.credential).toBeDefined();
  });

  it("uses the service-account key when set, otherwise Application Default Credentials (resolved lazily)", () => {
    const withKey = buildAdminOptions(parseServerEnv({ NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo", FIREBASE_SERVICE_ACCOUNT_KEY: key }));
    const withAdc = buildAdminOptions(parseServerEnv({ NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo" }));
    expect(withKey.credential).toBeDefined();
    // Building options never reads ADC from disk: a missing ADC fails on first use, reported as a configuration error.
    expect(withAdc.credential).toBeDefined();
    expect(withAdc.credential).not.toBe(withKey.credential);
    expect(withAdc.credential!.constructor).not.toBe(withKey.credential!.constructor);
  });

  it("names the broken variable without echoing a malformed service-account key", () => {
    const leaked = "SA-SECRET-VALUE-123";
    const run = (value: string) => () => buildAdminOptions(parseServerEnv({ NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo", FIREBASE_SERVICE_ACCOUNT_KEY: value }));
    expect(run(`{"oops": "${leaked}"`)).toThrow(/FIREBASE_SERVICE_ACCOUNT_KEY is not valid JSON/);
    expect(run(JSON.stringify({ project_id: "demo", client_email: "a@b.co", private_key: leaked }))).toThrow(/private_key/);
    for (const value of [`{"oops": "${leaked}"`, JSON.stringify({ project_id: "demo", client_email: "a@b.co", private_key: leaked })]) {
      try {
        run(value)();
      } catch (error) {
        expect((error as Error).message).not.toContain(leaked);
      }
    }
  });
});
