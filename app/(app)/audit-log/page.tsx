import { ScrollTextIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { AUDIT_ACTIONS, type AuditAction } from "@/domain/models/audit-log";
import { getNavItem } from "@/lib/navigation";
import { getDomainServices } from "@/lib/server/services";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Audit Log" };

const PAGE_SIZE = 100;

function metadataSummary(metadata: Record<string, string | number | boolean | null>): string {
  return Object.entries(metadata)
    .filter(([, v]) => v !== null && v !== "")
    .slice(0, 6)
    .map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`)
    .join(" · ");
}

/** Append-only audit trail (admins). Newest first; filterable by action. */
export default async function AuditLogPage({ searchParams }: PageProps<"/audit-log">) {
  const item = getNavItem("/audit-log");
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, "audit.read")) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission="audit.read" />
      </div>
    );
  }
  const raw = (await searchParams).action;
  const action =
    typeof raw === "string" && (AUDIT_ACTIONS as readonly string[]).includes(raw)
      ? (raw as AuditAction)
      : null;
  const orgId = workspace.active.organization.id;
  const page = await getDomainServices().repos.auditLogs.listFiltered(
    orgId,
    action ? { action } : {},
    { limit: PAGE_SIZE },
  );
  const groups = [...new Set(AUDIT_ACTIONS.map((a) => a.split(".")[0]!))];

  return (
    <div className="space-y-6">
      <PageHeader
        title={item.title}
        description="Append-only record of security-relevant actions in this organization, newest first."
      />
      <nav aria-label="Filter by action" className="flex flex-wrap items-center gap-1 text-sm">
        <Link
          href="/audit-log"
          aria-current={!action ? "page" : undefined}
          className={cn(
            "rounded-md border px-2.5 py-1",
            !action ? "border-primary text-primary" : "text-muted-foreground hover:bg-muted",
          )}
        >
          All actions
        </Link>
        {action && (
          <span className="text-muted-foreground px-2">
            Filtered: <span className="font-mono">{action}</span>
          </span>
        )}
        <details className="relative">
          <summary className="text-muted-foreground hover:bg-muted cursor-pointer rounded-md border px-2.5 py-1">
            Choose action…
          </summary>
          <div className="bg-popover absolute z-10 mt-1 grid max-h-80 w-72 gap-2 overflow-y-auto rounded-md border p-3 shadow-md">
            {groups.map((g) => (
              <div key={g}>
                <p className="text-muted-foreground text-xs font-medium uppercase">
                  {g.replace(/_/g, " ")}
                </p>
                <ul className="mt-1 space-y-0.5">
                  {AUDIT_ACTIONS.filter((a) => a.startsWith(`${g}.`)).map((a) => (
                    <li key={a}>
                      <Link
                        href={`/audit-log?action=${a}`}
                        className="font-mono text-xs hover:underline"
                      >
                        {a}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </details>
      </nav>

      {page.items.length === 0 ? (
        <EmptyState
          icon={ScrollTextIcon}
          title="No audit events recorded"
          description={
            action
              ? "No events for this action yet."
              : "Security-relevant actions appear here as they happen."
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead className="hidden md:table-cell">Resource</TableHead>
                <TableHead className="hidden lg:table-cell">Details</TableHead>
                <TableHead className="hidden xl:table-cell">IP / client</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.items.map(({ id, data }) => (
                <TableRow key={id} className="align-top">
                  <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                    <time dateTime={data.timestamp.toISOString()}>
                      {data.timestamp.toLocaleString("en", {
                        dateStyle: "medium",
                        timeStyle: "medium",
                      })}
                    </time>
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary" className="font-mono">
                      {data.action}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-sm">
                    {data.actorEmail ?? (
                      <span className="font-mono text-xs">{data.actorUserId}</span>
                    )}
                  </TableCell>
                  <TableCell className="hidden font-mono text-xs md:table-cell">
                    {data.resourceType ? `${data.resourceType}/${data.resourceId}` : "—"}
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden max-w-md text-xs whitespace-normal lg:table-cell">
                    {metadataSummary(data.metadata) || "—"}
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden text-xs xl:table-cell">
                    {data.ipAddress ?? "—"}
                    {data.userAgent && (
                      <div className="max-w-48 truncate" title={data.userAgent}>
                        {data.userAgent}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {page.nextCursor && (
        <p className="text-muted-foreground text-sm">Showing the latest {PAGE_SIZE} events.</p>
      )}
    </div>
  );
}
