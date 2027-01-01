import { act, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "@/components/providers/auth-provider";
import { useAuth } from "@/hooks/use-auth";
import type { AuthService, AuthUser } from "@/services/auth/auth-service";
import type { AppError } from "@/types/common";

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

function controllableService() {
  let emit: (user: AuthUser | null) => void = () => undefined;
  let fail: (error: AppError) => void = () => undefined;
  const service: AuthService = {
    signInWithEmail: vi.fn().mockResolvedValue({ ok: true, value: ada }),
    register: vi.fn().mockResolvedValue({ ok: true, value: ada }),
    signInWithGoogle: vi.fn().mockResolvedValue({ ok: true, value: ada }),
    sendPasswordReset: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
    signOut: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
    onAuthStateChanged: vi.fn((listener, onError) => {
      emit = listener;
      fail = onError ?? (() => undefined);
      return () => undefined;
    }),
  };
  return {
    service,
    emit: (u: AuthUser | null) => act(() => emit(u)),
    fail: (e: AppError) => act(() => fail(e)),
  };
}

function Probe() {
  const auth = useAuth();
  return (
    <p>
      {auth.loading
        ? "loading"
        : auth.isAuthenticated
          ? `signed in as ${auth.user?.email}`
          : "signed out"}
      {auth.error && ` (${auth.error.message})`}
    </p>
  );
}

describe("AuthProvider / useAuth", () => {
  it("stays loading until Firebase reports the restored session", () => {
    const { service, emit } = controllableService();
    render(
      <AuthProvider service={service}>
        <Probe />
      </AuthProvider>,
    );
    expect(screen.getByText("loading")).toBeInTheDocument();
    emit(ada);
    expect(screen.getByText("signed in as ada@example.com")).toBeInTheDocument();
    emit(null);
    expect(screen.getByText("signed out")).toBeInTheDocument();
  });

  it("surfaces configuration errors instead of loading forever", () => {
    const { service, emit, fail } = controllableService();
    render(
      <AuthProvider service={service}>
        <Probe />
      </AuthProvider>,
    );
    fail({ code: "unavailable", message: "Sign-in is not configured correctly." });
    emit(null);
    expect(
      screen.getByText("signed out (Sign-in is not configured correctly.)"),
    ).toBeInTheDocument();
  });

  it("exposes signIn, signUp, signInWithGoogle, signOut and resetPassword", async () => {
    const { service } = controllableService();
    let api: ReturnType<typeof useAuth> | undefined;
    function Capture({ onReady }: { onReady: (value: ReturnType<typeof useAuth>) => void }) {
      const auth = useAuth();
      useEffect(() => {
        onReady(auth);
      }, [auth, onReady]);
      return null;
    }
    render(
      <AuthProvider service={service}>
        <Capture onReady={(value) => (api = value)} />
      </AuthProvider>,
    );
    await api!.signIn({ email: "ada@example.com", password: "pw" });
    await api!.signUp({ displayName: "Ada", email: "ada@example.com", password: "longenough" });
    await api!.signInWithGoogle();
    await api!.resetPassword("ada@example.com");
    await api!.signOut();
    expect(service.signInWithEmail).toHaveBeenCalled();
    expect(service.register).toHaveBeenCalled();
    expect(service.signInWithGoogle).toHaveBeenCalled();
    expect(service.sendPasswordReset).toHaveBeenCalledWith("ada@example.com");
    expect(service.signOut).toHaveBeenCalled();
  });

  it("useAuth outside the provider fails loudly", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<Probe />)).toThrow(/AuthProvider/);
  });
});
