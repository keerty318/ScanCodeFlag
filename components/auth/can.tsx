"use client";

import type { ReactNode } from "react";
import type { Permission } from "@/domain/rbac/roles";
import { useCan } from "@/hooks/use-workspace";

/** Renders children only when the current role has the permission. */
export function Can({
  permission,
  children,
  fallback = null,
}: {
  permission: Permission;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  return useCan(permission) ? children : fallback;
}
