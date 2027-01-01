"use client";

import { createContext, type ReactNode } from "react";
import type { Role } from "@/domain/rbac/roles";

export interface WorkspaceOrganization {
  id: string;
  name: string;
  role: Role;
}

export interface WorkspaceUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

/** Serializable snapshot of the server-verified workspace, for client UI decisions. */
export interface WorkspaceValue {
  user: WorkspaceUser;
  organization: WorkspaceOrganization;
  organizations: WorkspaceOrganization[];
}

export const WorkspaceContext = createContext<WorkspaceValue | null>(null);

export function WorkspaceProvider({ value, children }: { value: WorkspaceValue; children: ReactNode }) {
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
