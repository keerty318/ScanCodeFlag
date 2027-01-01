"use client";

import { CheckIcon, ChevronsUpDownIcon, PlusIcon } from "lucide-react";
import Link from "next/link";
import { useTransition } from "react";
import { toast } from "sonner";
import { selectOrganizationAction } from "@/app/(app)/actions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { ROLE_LABELS } from "@/domain/rbac/roles";
import { useWorkspace } from "@/hooks/use-workspace";

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}

export function OrgSwitcher() {
  const { organization, organizations } = useWorkspace();
  const [pending, startTransition] = useTransition();

  function select(orgId: string) {
    if (orgId === organization.id) return;
    startTransition(async () => {
      const result = await selectOrganizationAction(orgId);
      if (!result.ok) toast.error(result.error.message);
    });
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              aria-label={`Current organization: ${organization.name}. Switch organization`}
              disabled={pending}
              className="data-[state=open]:bg-sidebar-accent"
            >
              <span className="bg-primary text-primary-foreground grid size-8 shrink-0 place-items-center rounded-md text-xs font-semibold">
                {initials(organization.name)}
              </span>
              <span className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate font-medium">{organization.name}</span>
                <span className="text-muted-foreground truncate text-xs">
                  {ROLE_LABELS[organization.role]}
                </span>
              </span>
              <ChevronsUpDownIcon className="ml-auto size-4" aria-hidden />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel className="text-muted-foreground text-xs">
              Organizations
            </DropdownMenuLabel>
            {organizations.map((org) => (
              <DropdownMenuItem key={org.id} onSelect={() => select(org.id)}>
                <span className="min-w-0 flex-1 truncate">{org.name}</span>
                <span className="text-muted-foreground text-xs">{ROLE_LABELS[org.role]}</span>
                {org.id === organization.id && (
                  <CheckIcon className="size-4" aria-label="Current" />
                )}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href="/onboarding?new=1">
                <PlusIcon /> Create or join organization
              </Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
