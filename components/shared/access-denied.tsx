import { LockIcon } from "lucide-react";
import Link from "next/link";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { ROLE_LABELS, minimumRoleFor, type Permission } from "@/domain/rbac/roles";

export function AccessDenied({ permission }: { permission: Permission }) {
  return (
    <EmptyState
      icon={LockIcon}
      title="You don't have access to this page"
      description={`This area requires the ${ROLE_LABELS[minimumRoleFor(permission)]} role or higher. Ask an organization admin if you need access.`}
      action={
        <Button variant="outline" asChild>
          <Link href="/dashboard">Back to dashboard</Link>
        </Button>
      }
    />
  );
}
