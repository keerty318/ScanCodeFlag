import { cookies } from "next/headers";
import { SessionGuard } from "@/components/auth/session-guard";
import { AppHeader } from "@/components/layout/app-header";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { requireWorkspace } from "@/lib/server/workspace";

export default async function AppLayout({ children }: LayoutProps<"/">) {
  // Verifies the session cookie and membership; redirects to /login or /onboarding.
  const workspace = await requireWorkspace();
  // Persisted by the sidebar component so the collapsed state survives reloads.
  const sidebarState = (await cookies()).get("sidebar_state")?.value;

  const value: WorkspaceValue = {
    user: {
      uid: workspace.user.uid,
      email: workspace.user.email,
      displayName: workspace.user.displayName,
      photoURL: workspace.user.photoURL,
    },
    organization: {
      id: workspace.active.organization.id,
      name: workspace.active.organization.name,
      role: workspace.active.membership.role,
    },
    organizations: workspace.memberships.map((m) => ({
      id: m.organization.id,
      name: m.organization.name,
      role: m.membership.role,
    })),
  };

  return (
    <WorkspaceProvider value={value}>
      <SessionGuard />
      <SidebarProvider defaultOpen={sidebarState !== "false"}>
        <AppSidebar />
        <SidebarInset>
          <AppHeader />
          <div className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6 lg:p-8">{children}</div>
        </SidebarInset>
      </SidebarProvider>
    </WorkspaceProvider>
  );
}
