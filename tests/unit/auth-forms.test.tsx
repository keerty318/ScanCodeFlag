import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { LoginForm } from "@/components/auth/login-form";
import { RegisterForm } from "@/components/auth/register-form";
import { AuthProvider } from "@/components/providers/auth-provider";
import type { AuthService, AuthUser } from "@/services/auth/auth-service";

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The auth provider's default service would initialise Firebase; tests always inject one.
vi.mock("@/services/auth/auth-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/auth/auth-service")>()),
  getAuthService: () => {
    throw new Error("tests must inject an AuthService");
  },
}));

const user: AuthUser = {
  uid: "u1",
  email: "ada@example.com",
  emailVerified: true,
  displayName: "Ada",
  photoURL: null,
};

function fakeService(overrides: Partial<AuthService> = {}): AuthService {
  return {
    signInWithEmail: vi.fn().mockResolvedValue({ ok: true, value: user }),
    register: vi.fn().mockResolvedValue({ ok: true, value: user }),
    signInWithGoogle: vi.fn().mockResolvedValue({ ok: true, value: user }),
    sendPasswordReset: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
    signOut: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
    onAuthStateChanged: vi.fn().mockReturnValue(() => undefined),
    ...overrides,
  };
}

function renderWith(service: AuthService, ui: React.ReactNode) {
  return render(<AuthProvider service={service}>{ui}</AuthProvider>);
}

beforeEach(() => vi.clearAllMocks());

describe("LoginForm", () => {
  it("shows validation errors without calling the service", async () => {
    const service = fakeService();
    renderWith(service, <LoginForm next="/dashboard" />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByText("Enter your password.")).toBeInTheDocument();
    expect(service.signInWithEmail).not.toHaveBeenCalled();
  });

  it("signs in and navigates to the requested page", async () => {
    const service = fakeService();
    renderWith(service, <LoginForm next="/flags" />);
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(service.signInWithEmail).toHaveBeenCalledWith({
      email: "ada@example.com",
      password: "correct-horse",
    });
    expect(router.replace).toHaveBeenCalledWith("/flags");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("shows the service error and stays on the page", async () => {
    const service = fakeService({
      signInWithEmail: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "unauthenticated", message: "Incorrect email or password." },
      }),
    });
    renderWith(service, <LoginForm next="/dashboard" />);
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect email or password.");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("shows network failures without leaving the page", async () => {
    const service = fakeService({
      signInWithEmail: vi.fn().mockResolvedValue({
        ok: false,
        error: {
          code: "unavailable",
          message: "Network error. Check your connection and try again.",
        },
      }),
    });
    renderWith(service, <LoginForm next="/dashboard" />);
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Network error");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("reports a cancelled Google popup and stays on the page", async () => {
    const service = fakeService({
      signInWithGoogle: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "invalid-argument", message: "Google sign-in was cancelled." },
      }),
    });
    renderWith(service, <LoginForm next="/dashboard" />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Google sign-in was cancelled.");
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /continue with google/i })).toBeEnabled();
  });

  it("supports Google sign-in", async () => {
    const service = fakeService();
    renderWith(service, <LoginForm next="/dashboard" />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(service.signInWithGoogle).toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith("/dashboard");
  });
});

describe("RegisterForm", () => {
  it("validates name, email and password length", async () => {
    const service = fakeService();
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.type(screen.getByLabelText("Work email"), "not-an-email");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Enter your name.")).toBeInTheDocument();
    expect(screen.getByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByText("Use at least 8 characters.")).toBeInTheDocument();
    expect(service.register).not.toHaveBeenCalled();
  });

  it("registers and continues to onboarding", async () => {
    const service = fakeService();
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.type(screen.getByLabelText("Full name"), "Ada Lovelace");
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "analytical-engine");
    await userEvent.type(screen.getByLabelText("Confirm password"), "analytical-engine");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(service.register).toHaveBeenCalledWith({
      displayName: "Ada Lovelace",
      email: "ada@example.com",
      password: "analytical-engine",
    });
    expect(router.replace).toHaveBeenCalledWith("/onboarding");
  });

  it("rejects mismatched passwords without calling the service", async () => {
    const service = fakeService();
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.type(screen.getByLabelText("Full name"), "Ada");
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "analytical-engine");
    await userEvent.type(screen.getByLabelText("Confirm password"), "analytical-engin3");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Passwords do not match.")).toBeInTheDocument();
    expect(service.register).not.toHaveBeenCalled();
  });

  it("requires the confirmation", async () => {
    const service = fakeService();
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.type(screen.getByLabelText("Password"), "analytical-engine");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Confirm your password.")).toBeInTheDocument();
    expect(service.register).not.toHaveBeenCalled();
  });

  it("supports Google sign-up and continues to the next step", async () => {
    const service = fakeService();
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.click(screen.getByRole("button", { name: /sign up with google/i }));
    expect(service.signInWithGoogle).toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith("/onboarding");
  });

  it("surfaces duplicate-account errors", async () => {
    const service = fakeService({
      register: vi.fn().mockResolvedValue({
        ok: false,
        error: {
          code: "conflict",
          message: "An account with this email already exists. Try signing in instead.",
        },
      }),
    });
    renderWith(service, <RegisterForm next="/onboarding" />);
    await userEvent.type(screen.getByLabelText("Full name"), "Ada");
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "long-enough");
    await userEvent.type(screen.getByLabelText("Confirm password"), "long-enough");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already exists/);
  });
});

describe("ForgotPasswordForm", () => {
  it("confirms without revealing whether the account exists", async () => {
    const service = fakeService();
    renderWith(service, <ForgotPasswordForm />);
    await userEvent.type(screen.getByLabelText("Work email"), "ghost@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(service.sendPasswordReset).toHaveBeenCalledWith("ghost@example.com");
    expect(
      await screen.findByText(/If an account exists for ghost@example.com/),
    ).toBeInTheDocument();
  });

  it("validates the email before calling Firebase", async () => {
    const service = fakeService();
    renderWith(service, <ForgotPasswordForm />);
    await userEvent.type(screen.getByLabelText("Work email"), "not-an-email");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(service.sendPasswordReset).not.toHaveBeenCalled();
  });

  it("shows Firebase errors and keeps the form", async () => {
    const service = fakeService({
      sendPasswordReset: vi.fn().mockResolvedValue({
        ok: false,
        error: {
          code: "unavailable",
          message: "Too many attempts. Wait a moment and try again.",
        },
      }),
    });
    renderWith(service, <ForgotPasswordForm />);
    await userEvent.type(screen.getByLabelText("Work email"), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    expect(screen.getByRole("button", { name: "Send reset link" })).toBeInTheDocument();
  });
});

describe("before hydration (server-rendered HTML)", () => {
  // A click before React hydrates would submit the form natively. The HTML must
  // never allow that: the button is disabled, and the method is POST so nothing
  // could land in the URL anyway.
  it.each([
    ["Sign in", <LoginForm key="l" next="/dashboard" />],
    ["Create account", <RegisterForm key="r" next="/dashboard" />],
    ["Reset password", <ForgotPasswordForm key="f" />],
  ])("%s: submit disabled, method=post", async (label, ui) => {
    const { renderToString } = await import("react-dom/server");
    const html = renderToString(<AuthProvider service={fakeService()}>{ui}</AuthProvider>);
    const form = html.match(new RegExp(`<form[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? "";
    expect(form).toContain('method="post"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });
});
