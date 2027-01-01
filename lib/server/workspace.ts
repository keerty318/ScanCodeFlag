import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { hasPermission, type Permission } from "@/domain/rbac/roles";
import type { Actor, MembershipWithOrganization } from "@/domain/organizations/types";
import { getCurrentUser } from "@/lib/auth/current-user";
import { REQUEST_PATH_HEADER, loginRedirectUrl, ONBOARDING_PATH } from "@/lib/auth/redirects";
import type { SessionUser } from "@/lib/firebase/server/session";
import { getOrganizationService } from "@/lib/server/services";

/** httpOnly cookie remembering the selected organization (validated on every read). */
export const ACTIVE_ORG_COOKIE = "ffm_active_org";

export type WorkspaceContext =
  | { status: "unauthenticated" }
  | { status: "no-organization"; user: SessionUser }
  | {
      status: "ready";
      user: SessionUser;
      memberships: MembershipWithOrganization[];
      active: MembershipWithOrganization;
    };

export type ReadyWorkspace = Extract<WorkspaceContext, { status: "ready" }>;

export function toActor(user: SessionUser): Actor {
  return { uid: user.uid, email: user.email, displayName: user.displayName };
}

/** Resolves user → memberships → active organization once per request. */
export const getWorkspace = cache(async (): Promise<WorkspaceContext> => {
  const user = await getCurrentUser();
  if (!user) return { status: "unauthenticated" };

  const memberships = await getOrganizationService().listMemberships(user.uid);
  if (!memberships.length) return { status: "no-organization", user };

  const preferred = (await cookies()).get(ACTIVE_ORG_COOKIE)?.value;
  const active = memberships.find((m) => m.organization.id === preferred) ?? memberships[0]!;
  return { status: "ready", user, memberships, active };
});

/** /login, keeping the requested page (from proxy.ts) as the post-login destination. */
async function loginRedirect(): Promise<never> {
  const requested = (await headers()).get(REQUEST_PATH_HEADER);
  redirect(loginRedirectUrl(requested ?? "/dashboard"));
}

/** For workspace pages: redirects to /login or /onboarding when not ready. */
export async function requireWorkspace(): Promise<ReadyWorkspace> {
  const workspace = await getWorkspace();
  if (workspace.status === "unauthenticated") return loginRedirect();
  if (workspace.status === "no-organization") redirect(ONBOARDING_PATH);
  return workspace;
}

export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) return loginRedirect();
  return user;
}

export function canInWorkspace(workspace: ReadyWorkspace, permission: Permission): boolean {
  return hasPermission(workspace.active.membership.role, permission);
}
