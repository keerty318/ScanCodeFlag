import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Auth } from "firebase/auth";
import { mapAuthError } from "@/services/auth/auth-errors";
import { createSessionClient, type SessionClient } from "@/services/auth/session-client";

const firebaseAuth = vi.hoisted(() => ({
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  updateProfile: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  onIdTokenChanged: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  ...firebaseAuth,
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
}));
vi.mock("@/lib/firebase/client/app", () => ({ getFirebaseAuth: vi.fn() }));

const { createAuthService } = await import("@/services/auth/auth-service");

const fakeAuth = {} as Auth;
const user = {
  uid: "u1",
  email: "ada@example.com",
  emailVerified: true,
  displayName: "Ada",
  photoURL: null,
  getIdToken: vi.fn().mockResolvedValue("id-token"),
};

function sessionStub(createOk = true): SessionClient {
  return {
    create: vi
      .fn()
      .mockResolvedValue(
        createOk
          ? { ok: true, value: undefined }
          : { ok: false, error: { code: "unauthenticated", message: "nope" } },
      ),
    destroy: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  firebaseAuth.signOut.mockResolvedValue(undefined);
});

describe("mapAuthError", () => {
  it("uses one message for all credential failures", () => {
    const a = mapAuthError({ code: "auth/user-not-found" });
    const b = mapAuthError({ code: "auth/wrong-password" });
    const c = mapAuthError({ code: "auth/invalid-credential" });
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it.each([
    ["auth/invalid-credential", "The email or password is incorrect."],
    ["auth/email-already-in-use", /already exists/],
    ["auth/weak-password", /Please choose a stronger password/],
    ["auth/popup-closed-by-user", "Google sign-in was cancelled."],
    ["auth/network-request-failed", /Network error/],
    ["auth/user-disabled", /disabled/],
    ["auth/too-many-requests", /Too many attempts/],
    ["auth/invalid-email", "Enter a valid email address."],
    ["auth/invalid-api-key", /not configured correctly/],
    ["app/invalid-client-config", /not configured correctly/],
  ])("maps %s to a friendly message", (code, message) => {
    expect(
      mapAuthError({ code, message: "Firebase: internal detail (auth/xyz)." }).message,
    ).toMatch(message);
  });

  it("never exposes raw Firebase messages", () => {
    expect(
      mapAuthError({
        code: "auth/something-new",
        message: "Firebase: Error (auth/something-new) at stack",
      }).message,
    ).not.toMatch(/Firebase|auth\//);
  });

  it("falls back to a generic error", () => {
    expect(mapAuthError(new Error("boom")).code).toBe("internal");
    expect(mapAuthError(null).code).toBe("internal");
  });
});

describe("auth service", () => {
  it("validates input before calling Firebase", async () => {
    const service = createAuthService(() => fakeAuth, sessionStub());
    const result = await service.signInWithEmail({ email: "nope", password: "x" });
    expect(result.ok).toBe(false);
    expect(firebaseAuth.signInWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it("signs in and creates a server session with a fresh token", async () => {
    firebaseAuth.signInWithEmailAndPassword.mockResolvedValue({ user });
    const session = sessionStub();
    const service = createAuthService(() => fakeAuth, session);
    const result = await service.signInWithEmail({ email: " Ada@Example.com ", password: "pw" });
    expect(firebaseAuth.signInWithEmailAndPassword).toHaveBeenCalledWith(
      fakeAuth,
      "ada@example.com",
      "pw",
    );
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(session.create).toHaveBeenCalledWith("id-token");
    expect(result).toMatchObject({ ok: true, value: { uid: "u1", email: "ada@example.com" } });
  });

  it("signs out locally when the server session cannot be created", async () => {
    firebaseAuth.signInWithPopup.mockResolvedValue({ user });
    const service = createAuthService(() => fakeAuth, sessionStub(false));
    const result = await service.signInWithGoogle();
    expect(result.ok).toBe(false);
    expect(firebaseAuth.signOut).toHaveBeenCalled();
  });

  it("maps Firebase errors", async () => {
    firebaseAuth.createUserWithEmailAndPassword.mockRejectedValue({
      code: "auth/email-already-in-use",
    });
    const service = createAuthService(() => fakeAuth, sessionStub());
    const result = await service.register({
      displayName: "Ada",
      email: "a@b.co",
      password: "longenough",
    });
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("registers, sets the display name and creates the server session", async () => {
    firebaseAuth.createUserWithEmailAndPassword.mockResolvedValue({ user });
    const session = sessionStub();
    const service = createAuthService(() => fakeAuth, session);
    const result = await service.register({
      displayName: " Ada ",
      email: "Ada@Example.com",
      password: "longenough",
    });
    expect(firebaseAuth.createUserWithEmailAndPassword).toHaveBeenCalledWith(
      fakeAuth,
      "ada@example.com",
      "longenough",
    );
    expect(firebaseAuth.updateProfile).toHaveBeenCalledWith(user, { displayName: "Ada" });
    // The token is refreshed after updateProfile so the session (and profile) carry the name.
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(session.create).toHaveBeenCalledWith("id-token");
    expect(result.ok).toBe(true);
  });

  it("rejects weak passwords and invalid emails before calling Firebase", async () => {
    const service = createAuthService(() => fakeAuth, sessionStub());
    expect(
      await service.register({ displayName: "Ada", email: "a@b.co", password: "short" }),
    ).toMatchObject({ ok: false, error: { message: "Use at least 8 characters." } });
    expect(
      await service.register({ displayName: "Ada", email: "nope", password: "longenough" }),
    ).toMatchObject({ ok: false, error: { message: "Enter a valid email address." } });
    expect(firebaseAuth.createUserWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it("reuses an existing Google account (no account creation)", async () => {
    firebaseAuth.signInWithPopup.mockResolvedValue({ user });
    const session = sessionStub();
    const service = createAuthService(() => fakeAuth, session);
    expect(await service.signInWithGoogle()).toMatchObject({ ok: true, value: { uid: "u1" } });
    expect(firebaseAuth.createUserWithEmailAndPassword).not.toHaveBeenCalled();
    expect(session.create).toHaveBeenCalledWith("id-token");
  });

  it("reports a cancelled Google popup without creating a session", async () => {
    firebaseAuth.signInWithPopup.mockRejectedValue({ code: "auth/popup-closed-by-user" });
    const session = sessionStub();
    const service = createAuthService(() => fakeAuth, session);
    expect(await service.signInWithGoogle()).toEqual({
      ok: false,
      error: { code: "invalid-argument", message: "Google sign-in was cancelled." },
    });
    expect(session.create).not.toHaveBeenCalled();
  });

  it.each([
    ["auth/invalid-credential", "unauthenticated"],
    ["auth/user-disabled", "permission-denied"],
    ["auth/too-many-requests", "unavailable"],
    ["auth/network-request-failed", "unavailable"],
  ])("maps sign-in failure %s", async (code, expected) => {
    firebaseAuth.signInWithEmailAndPassword.mockRejectedValue({ code });
    const service = createAuthService(() => fakeAuth, sessionStub());
    expect(
      await service.signInWithEmail({ email: "ada@example.com", password: "pw" }),
    ).toMatchObject({ ok: false, error: { code: expected } });
  });

  it("reports a missing Firebase configuration as a friendly error", async () => {
    const service = createAuthService(() => {
      throw Object.assign(new Error("Invalid or missing public environment variables"), {
        code: "app/invalid-client-config",
      });
    }, sessionStub());
    expect(
      await service.signInWithEmail({ email: "ada@example.com", password: "pw" }),
    ).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: expect.stringMatching(/not configured/) },
    });
  });

  it("auth listener: never stays loading when Firebase cannot initialise", async () => {
    const service = createAuthService(() => {
      throw Object.assign(new Error("bad config"), { code: "app/invalid-client-config" });
    }, sessionStub());
    const listener = vi.fn();
    const onError = vi.fn();
    service.onAuthStateChanged(listener, onError);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledWith(null);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "unavailable" }));
  });

  it("auth listener: maps Firebase users and signed-out state", () => {
    let emit: (u: unknown) => void = () => undefined;
    firebaseAuth.onIdTokenChanged.mockImplementation(
      (_auth: unknown, next: (u: unknown) => void) => {
        emit = next;
        return () => undefined;
      },
    );
    const service = createAuthService(() => fakeAuth, sessionStub());
    const listener = vi.fn();
    service.onAuthStateChanged(listener);
    emit(user);
    emit(null);
    expect(listener).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ uid: "u1", email: "ada@example.com" }),
    );
    expect(listener).toHaveBeenNthCalledWith(2, null);
  });

  it("password reset: rejects invalid emails and surfaces Firebase errors", async () => {
    const service = createAuthService(() => fakeAuth, sessionStub());
    expect(await service.sendPasswordReset("nope")).toMatchObject({
      ok: false,
      error: { code: "invalid-argument" },
    });
    firebaseAuth.sendPasswordResetEmail.mockRejectedValueOnce({
      code: "auth/network-request-failed",
    });
    expect(await service.sendPasswordReset("ada@example.com")).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    firebaseAuth.sendPasswordResetEmail.mockResolvedValueOnce(undefined);
    expect(await service.sendPasswordReset("Ada@Example.com")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(firebaseAuth.sendPasswordResetEmail).toHaveBeenLastCalledWith(
      fakeAuth,
      "ada@example.com",
    );
  });

  it("does not reveal whether a reset email address exists", async () => {
    firebaseAuth.sendPasswordResetEmail.mockRejectedValue({ code: "auth/user-not-found" });
    const service = createAuthService(() => fakeAuth, sessionStub());
    expect(await service.sendPasswordReset("ghost@example.com")).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("destroys the server session and signs out", async () => {
    const session = sessionStub();
    const service = createAuthService(() => fakeAuth, session);
    expect((await service.signOut()).ok).toBe(true);
    expect(session.destroy).toHaveBeenCalled();
    expect(firebaseAuth.signOut).toHaveBeenCalledWith(fakeAuth);
  });
});

describe("session client", () => {
  it("posts the id token as JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const result = await createSessionClient(fetchMock).create("tok");
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/session",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ idToken: "tok" }) }),
    );
  });

  it("surfaces server error codes", async () => {
    const body = JSON.stringify({ error: { code: "unauthenticated", message: "Sign in again" } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 401 }));
    expect(await createSessionClient(fetchMock).create("tok")).toEqual({
      ok: false,
      error: { code: "unauthenticated", message: "Sign in again" },
    });
  });

  it("reports network failures as unavailable", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    expect(await createSessionClient(fetchMock).destroy()).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
  });
});
