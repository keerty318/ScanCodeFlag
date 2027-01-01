// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const admin = vi.hoisted(() => ({
  verifyIdToken: vi.fn(),
  createSessionCookie: vi.fn(),
  verifySessionCookie: vi.fn(),
}));
vi.mock("@/lib/firebase/server/admin", () => ({ getAdminAuth: () => admin }));
vi.mock("@/lib/env/server", () => ({ getServerEnv: () => ({ SESSION_COOKIE_MAX_AGE: 3600 }) }));

const { AdminConfigurationError, createSessionCookie, verifySessionCookie } =
  await import("@/lib/firebase/server/session");

const nowSeconds = () => Math.floor(Date.now() / 1000);
const token = (overrides = {}) => ({
  uid: "u1",
  email: "ada@example.com",
  email_verified: true,
  name: "Ada",
  auth_time: nowSeconds(),
  firebase: { sign_in_provider: "password" },
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  admin.createSessionCookie.mockResolvedValue("cookie");
});

describe("createSessionCookie", () => {
  it("creates a session for a fresh, valid token (revocation checked)", async () => {
    admin.verifyIdToken.mockResolvedValue(token());
    const result = await createSessionCookie("id-token");
    expect(admin.verifyIdToken).toHaveBeenCalledWith("id-token", true);
    expect(result).toMatchObject({
      ok: true,
      value: {
        cookie: "cookie",
        maxAge: 3600,
        user: { uid: "u1", displayName: "Ada", signInProvider: "password" },
      },
    });
  });

  it("rejects expired, revoked or forged tokens as unauthenticated", async () => {
    for (const code of ["auth/id-token-expired", "auth/id-token-revoked", "auth/argument-error"]) {
      admin.verifyIdToken.mockRejectedValueOnce(Object.assign(new Error("x"), { code }));
      expect(await createSessionCookie("id-token")).toMatchObject({
        ok: false,
        error: { code: "unauthenticated" },
      });
    }
  });

  it("requires a recent sign-in", async () => {
    admin.verifyIdToken.mockResolvedValue(token({ auth_time: nowSeconds() - 3600 }));
    expect(await createSessionCookie("id-token")).toMatchObject({
      ok: false,
      error: { code: "unauthenticated" },
    });
    expect(admin.createSessionCookie).not.toHaveBeenCalled();
  });

  it("treats missing Admin credentials as a server configuration error, not a bad token", async () => {
    admin.verifyIdToken.mockRejectedValue(
      Object.assign(new Error("Could not load the default credentials"), {
        code: "app/invalid-credential",
      }),
    );
    const error = await createSessionCookie("id-token").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminConfigurationError);
    expect((error as Error).message).toMatch(/FIREBASE_SERVICE_ACCOUNT_KEY/);
  });
});

describe("verifySessionCookie", () => {
  it("returns null for missing or invalid cookies", async () => {
    expect(await verifySessionCookie(undefined)).toBeNull();
    admin.verifySessionCookie.mockRejectedValue(new Error("revoked"));
    expect(await verifySessionCookie("bad")).toBeNull();
  });
});
