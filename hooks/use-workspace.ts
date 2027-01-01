"use client";

import { useContext } from "react";
import { WorkspaceContext, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { hasPermission, type Permission } from "@/domain/rbac/roles";

export function useWorkspace(): WorkspaceValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace must be used within <WorkspaceProvider>");
  return value;
}

/**
 * Frontend permission check for showing/hiding UI. Never a security boundary:
 * Server Actions and Security Rules enforce the same permissions.
 */
export function useCan(permission: Permission): boolean {
  return hasPermission(useWorkspace().organization.role, permission);
}
