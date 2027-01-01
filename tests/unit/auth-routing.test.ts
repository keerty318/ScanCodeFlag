// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Server-side routing after authentication:
 *   unauthenticated → /login?next=<requested page>
 *   authenticated without an organization → /onboarding
 *   authenticated member → the requested page (default /dashboard)
 *   auth pages (/login, /register) bounce signed-in users onward
 */

const m = vi.hoisted(() => ({
  user: null as null | {
    uid: string;
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
    emailVerified: boolean;
    signInProvider: string | null;
  },
  memberships: [] as unknown[],
  cookies: new Map<string, string>(),
  requestPath: null as string | null,
}));

class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (m.cookies.has(name) ? { value: m.cookies.get(name) } : undefined),
  }),
  headers: async () => new Headers(m.requestPath ? { "x-ffm-request-path": m.requestPath } : {}),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => m.user }));
vi.mock("@/lib/server/services", () => ({
  getOrganizationService: () => ({ listMemberships: async () => m.memberships }),
}));
vi.mock("@/components/onboarding/onboarding-flow", () => ({ OnboardingFlow: () => null }));
vi.mock("@/components/auth/login-form", () => ({ LoginForm: () => null }));
vi.mock("@/components/auth/register-form", () => ({ RegisterForm: () => null }));

const { requireWorkspace, requireUser } = await import("@/lib/server/workspace");
const { default: OnboardingPage } = await import("@/app/onboarding/page");
const { default: LoginPage } = await import("@/app/(auth)/login/page");
const { default: RegisterPage } = await import("@/app/(auth)/register/page");

const ada = {
  uid: "u1",
  email: "ada@example.com",
  displayName: "Ada",
  photoURL: null,
  emailVerified: true,
  signInProvider: "password",
};
const membership = (id: string, role = "admin") => ({
  organization: {
    id,
    name: `Org ${id}`,
    slug: id,
    createdBy: "u1",
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  membership: {
    organizationId: id,
    uid: "u1",
    role,
    email: "ada@example.com",
    displayName: "Ada",
    joinedAt: new Date(),
    invitedBy: null,
  },
});

async function redirectOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
}

const props = <T extends Record<string, string>>(searchParams: T) =>
  ({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }) as never;

beforeEach(() => {
  m.user = null;
  m.memberships = [];
  m.cookies.clear();
  m.requestPath = null;
});

describe("protected workspace pages (requireWorkspace)", () => {
  it("unauthenticated → /login, keeping the requested page", async () => {
    m.requestPath = "/findings/123";
    expect(await redirectOf(requireWorkspace())).toBe("/login?next=%2Ffindings%2F123");
  });

  it("unauthenticated without a known path → /login?next=/dashboard", async () => {
    expect(await redirectOf(requireWorkspace())).toBe("/login?next=%2Fdashboard");
  });

  it("authenticated user without an organization → /onboarding", async () => {
    m.user = ada;
    m.requestPath = "/settings";
    expect(await redirectOf(requireWorkspace())).toBe("/onboarding");
  });

  it("existing organization member → renders (dashboard, findings, settings)", async () => {
    m.user = ada;
    m.memberships = [membership("org1", "viewer")];
    for (const path of ["/dashboard", "/findings", "/settings"]) {
      m.requestPath = path;
      const workspace = await requireWorkspace();
      expect(workspace.status).toBe("ready");
      // The role comes from the server-side membership document.
      expect(workspace.active.membership.role).toBe("viewer");
    }
  });

  it("uses the selected organization when the user belongs to several", async () => {
    m.user = ada;
    m.memberships = [membership("org1"), membership("org2", "maintainer")];
    m.cookies.set("ffm_active_org", "org2");
    expect((await requireWorkspace()).active.organization.id).toBe("org2");
    m.cookies.set("ffm_active_org", "not-mine");
    expect((await requireWorkspace()).active.organization.id).toBe("org1");
  });

  it("requireUser sends signed-out users to /login", async () => {
    m.requestPath = "/onboarding";
    expect(await redirectOf(requireUser())).toBe("/login?next=%2Fonboarding");
  });
});

describe("/onboarding", () => {
  it("new user (no organization) stays on onboarding", async () => {
    m.user = ada;
    expect(await redirectOf(OnboardingPage(props({})))).toBeNull();
  });

  it("completed onboarding (existing member) → /dashboard", async () => {
    m.user = ada;
    m.memberships = [membership("org1")];
    expect(await redirectOf(OnboardingPage(props({})))).toBe("/dashboard");
  });

  it("members can still open an invite or add another organization", async () => {
    m.user = ada;
    m.memberships = [membership("org1")];
    expect(await redirectOf(OnboardingPage(props({ invite: "org2.token" })))).toBeNull();
    expect(await redirectOf(OnboardingPage(props({ new: "1" })))).toBeNull();
  });
});

describe("auth pages for signed-in users", () => {
  it("/login renders the form for signed-out users", async () => {
    expect(await redirectOf(LoginPage(props({})))).toBeNull();
  });

  it("/login sends a signed-in user to /dashboard (the layout then routes to onboarding if needed)", async () => {
    m.user = ada;
    expect(await redirectOf(LoginPage(props({})))).toBe("/dashboard");
  });

  it("/login honours a safe next and ignores auth-page or external targets", async () => {
    m.user = ada;
    expect(await redirectOf(LoginPage(props({ next: "/findings/123" })))).toBe("/findings/123");
    expect(await redirectOf(LoginPage(props({ next: "/login" })))).toBe("/dashboard");
    expect(await redirectOf(LoginPage(props({ next: "https://evil.example" })))).toBe("/dashboard");
  });

  it("/register sends a signed-in user onward to onboarding by default", async () => {
    m.user = ada;
    expect(await redirectOf(RegisterPage(props({})))).toBe("/onboarding");
  });
});
