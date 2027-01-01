import { describe, expect, it } from "vitest";
import { parseClientEnv } from "@/lib/env/client";

const valid = {
  NEXT_PUBLIC_FIREBASE_API_KEY: "key",
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "demo.firebaseapp.com",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo",
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "demo.firebasestorage.app",
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "123",
  NEXT_PUBLIC_FIREBASE_APP_ID: "1:123:web:abc",
};

describe("parseClientEnv", () => {
  it("accepts a complete config and normalises optional values", () => {
    const env = parseClientEnv({
      ...valid,
      NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID: "",
      NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
    });
    expect(env.NEXT_PUBLIC_FIREBASE_PROJECT_ID).toBe("demo");
    expect(env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID).toBeUndefined();
    expect(env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS).toBe(true);
  });

  it("defaults emulator mode to off", () => {
    expect(parseClientEnv(valid).NEXT_PUBLIC_USE_FIREBASE_EMULATORS).toBe(false);
  });

  it("names the missing variables without leaking values", () => {
    expect(() => parseClientEnv({ ...valid, NEXT_PUBLIC_FIREBASE_API_KEY: undefined })).toThrow(
      /NEXT_PUBLIC_FIREBASE_API_KEY/,
    );
  });

  it("rejects an invalid emulator flag", () => {
    expect(() => parseClientEnv({ ...valid, NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "yes" })).toThrow(
      /NEXT_PUBLIC_USE_FIREBASE_EMULATORS/,
    );
  });
});
