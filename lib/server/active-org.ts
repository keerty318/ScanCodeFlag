import "server-only";
import { cookies } from "next/headers";
import { ACTIVE_ORG_COOKIE } from "@/lib/server/workspace";

/** Stores the active organization id. Membership is re-validated on every read. */
export async function setActiveOrgCookie(orgId: string): Promise<void> {
  (await cookies()).set(ACTIVE_ORG_COOKIE, orgId, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
}

export async function clearActiveOrgCookie(): Promise<void> {
  (await cookies()).delete(ACTIVE_ORG_COOKIE);
}
