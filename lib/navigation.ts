import {
  ClipboardCheckIcon,
  FileSearchIcon,
  FlagIcon,
  FolderGit2Icon,
  GitPullRequestIcon,
  HistoryIcon,
  ImportIcon,
  ScissorsIcon,
  LayoutDashboardIcon,
  ScanSearchIcon,
  SettingsIcon,
  type LucideIcon,
} from "lucide-react";
import { hasPermission, type Permission, type Role } from "@/domain/rbac/roles";

export interface NavItem {
  title: string;
  href: string;
  description: string;
  icon: LucideIcon;
  /** Permission required to see the item; enforced again by Security Rules. */
  permission: Permission;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: "Overview",
    items: [
      {
        title: "Dashboard",
        href: "/dashboard",
        description: "Flag health across your organization at a glance.",
        icon: LayoutDashboardIcon,
        permission: "dashboard.read",
      },
    ],
  },
  {
    label: "Code",
    items: [
      {
        title: "Repositories",
        href: "/repositories",
        description: "Repositories connected for feature flag analysis.",
        icon: FolderGit2Icon,
        permission: "repositories.read",
      },
      {
        title: "Scans",
        href: "/scans",
        description: "History and status of repository scans.",
        icon: ScanSearchIcon,
        permission: "scans.read",
      },
      {
        title: "Flags",
        href: "/flags",
        description: "Every feature flag discovered or imported, with its lifecycle state.",
        icon: FlagIcon,
        permission: "flags.read",
      },
      {
        title: "Findings",
        href: "/findings",
        description: "Stale, unused and risky flags identified by analysis.",
        icon: FileSearchIcon,
        permission: "findings.read",
      },
      {
        title: "Code Cleanup",
        href: "/cleanup",
        description: "Unused imports, functions, exports, files and unreachable code found by static analysis.",
        icon: ScissorsIcon,
        permission: "findings.read",
      },
    ],
  },
  {
    label: "Delivery",
    items: [
      {
        title: "Imports",
        href: "/imports",
        description: "Flag definitions imported from external flag providers and files.",
        icon: ImportIcon,
        permission: "imports.manage",
      },
      {
        title: "Pull Requests",
        href: "/pull-requests",
        description: "Cleanup pull requests awaiting approval or already opened.",
        icon: GitPullRequestIcon,
        permission: "pr.create",
      },
    ],
  },
  {
    label: "Governance",
    items: [
      {
        title: "Evaluation",
        href: "/evaluation",
        description: "Measure the accuracy of flag detection against reviewed results.",
        icon: ClipboardCheckIcon,
        permission: "evaluation.read",
      },
      {
        title: "Audit Log",
        href: "/audit-log",
        description: "A tamper-resistant record of security-sensitive actions.",
        icon: HistoryIcon,
        permission: "audit.read",
      },
    ],
  },
];

export const SETTINGS_NAV_ITEM: NavItem = {
  title: "Settings",
  href: "/settings",
  description: "Organization, members, integrations and preferences.",
  icon: SettingsIcon,
  permission: "org.read",
};

export const ALL_NAV_ITEMS: NavItem[] = [
  ...NAV_GROUPS.flatMap((g) => g.items),
  SETTINGS_NAV_ITEM,
];

/** Returns the nav item that owns a pathname, matching nested routes by prefix. */
export function findNavItem(pathname: string): NavItem | undefined {
  return ALL_NAV_ITEMS.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
}

export function isNavItemActive(item: NavItem, pathname: string): boolean {
  return findNavItem(pathname)?.href === item.href;
}

/**
 * Filters groups to the items a role may see; empty groups are dropped.
 * This is UX only: pages re-check permissions on the server and Security Rules
 * guard the data.
 */
export function navGroupsForRole(role: Role): NavGroup[] {
  return NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((i) => hasPermission(role, i.permission)),
  })).filter((g) => g.items.length > 0);
}

export function getNavItem(href: string): NavItem {
  const item = ALL_NAV_ITEMS.find((i) => i.href === href);
  if (!item) throw new Error(`Unknown navigation route: ${href}`);
  return item;
}
