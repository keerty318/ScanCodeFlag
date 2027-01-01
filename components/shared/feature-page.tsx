import type { ReactNode } from "react";
import { AccessDenied } from "@/components/shared/access-denied";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { getNavItem } from "@/lib/navigation";
import { canInWorkspace, requireWorkspace } from "@/lib/server/workspace";

interface FeaturePageProps {
  /** Route href registered in lib/navigation.ts; supplies title, description, icon and permission. */
  href: string;
  emptyTitle: string;
  emptyDescription: string;
  actions?: ReactNode;
  emptyAction?: ReactNode;
}

/**
 * Standard page frame for a workspace section that has no data yet. Checks
 * the route's permission on the server, so hidden nav items can't be reached
 * by typing the URL.
 */
export async function FeaturePage({
  href,
  emptyTitle,
  emptyDescription,
  actions,
  emptyAction,
}: FeaturePageProps) {
  const item = getNavItem(href);
  const workspace = await requireWorkspace();
  if (!canInWorkspace(workspace, item.permission)) {
    return (
      <div className="space-y-6">
        <PageHeader title={item.title} />
        <AccessDenied permission={item.permission} />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <PageHeader title={item.title} description={item.description} actions={actions} />
      <EmptyState
        icon={item.icon}
        title={emptyTitle}
        description={emptyDescription}
        action={emptyAction}
      />
    </div>
  );
}
