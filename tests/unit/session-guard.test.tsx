import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionGuard } from "@/components/auth/session-guard";
import { AuthProvider } from "@/components/providers/auth-provider";
import type { AuthService, AuthUser } from "@/services/auth/auth-service";

vi.mock("@/services/auth/auth-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/auth/auth-service")>()),
  getAuthService: () => {
    throw new Error("tests must inject an AuthService");
  },
}));

const ada: AuthUser = {
  uid: "u1",
  email: "ada@example.com",
  emailVerified: true,
  displayName: "Ada",
  photoURL: null,
};
const location = { reload: vi.fn(), replace: vi.fn() };

function setup() {
  let emit: (user: AuthUser | null) => void = () => undefined;
  const service = {
    onAuthStateChanged: vi.fn((listener: (u: AuthUser | null) => void) => {
      emit = listener;
      return () => undefined;
    }),
  } as unknown as AuthService;
  render(
    <AuthProvider service={service}>
      <SessionGuard />
    </AuthProvider>,
  );
  return (u: AuthUser | null) => act(() => emit(u));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("location", { ...window.location, ...location });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SessionGuard", () => {
  it("pages restored from the back/forward cache re-check the session; 401 → /login", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    setup();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.waitFor(() => expect(location.replace).toHaveBeenCalledWith("/login"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/session",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("history navigations from the HTTP cache re-check too; a valid session stays", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      { type: "back_forward" } as PerformanceNavigationTiming,
    ]);
    setup();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(location.replace).not.toHaveBeenCalled();
  });

  it("normal navigations do not re-check", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      { type: "navigate" } as PerformanceNavigationTiming,
    ]);
    setup();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("goes to /login when the user is signed out elsewhere", () => {
    const emit = setup();
    emit(ada);
    expect(location.replace).not.toHaveBeenCalled();
    emit(null);
    expect(location.replace).toHaveBeenCalledWith("/login");
  });

  it("never redirects on the initial signed-out state (no loop with the server session)", () => {
    const emit = setup();
    emit(null);
    expect(location.replace).not.toHaveBeenCalled();
  });
});
