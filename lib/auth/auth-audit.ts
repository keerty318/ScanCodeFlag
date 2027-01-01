import "server-only";
import type { AuditAction } from "@/domain/models";
import type { RequestContext } from "@/domain/security/request-context";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { writeAuditLog } from "@/lib/firebase/server/audit";
import { getOrganizationService } from "@/lib/server/services";

/** At most this many organizations receive a copy of one sign-in event. */
const MAX_ORGS = 20;

/**
 * Records a sign-in or sign-out in the audit log of every organization the
 * user belongs to (audit logs are organization-scoped, so each org's admins
 * see their members' sessions). Never throws: an audit failure is logged and
 * must not block signing in or out.
 */
export async function recordAuthEvent(
  action: Extract<AuditAction, "auth.login" | "auth.logout">,
  user: { uid: string; email: string | null },
  context: RequestContext,
  metadata: Record<string, string | number | boolean | null> = {},
): Promise<number> {
  try {
    const memberships = (await getOrganizationService().listMemberships(user.uid)).slice(
      0,
      MAX_ORGS,
    );
    await Promise.all(
      memberships.map((m) =>
        writeAuditLog({
          organizationId: m.organization.id,
          action,
          actorUid: user.uid,
          actorEmail: user.email,
          target: { type: "user", id: user.uid },
          metadata,
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
        }),
      ),
    );
    return memberships.length;
  } catch (error) {
    jsonConsoleLogger.log({
      severity: "ERROR",
      message: "Failed to record auth audit event",
      action,
      uid: user.uid,
      error: error instanceof Error ? error.name : "unknown",
    });
    return 0;
  }
}
