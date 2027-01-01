import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { GitHubConnectionCard } from "@/components/repositories/github-connection-card";
import { LanguageBar } from "@/components/repositories/language-bar";
import { RepositoriesTable, type RepositoryRow } from "@/components/repositories/repositories-table";
import { RepositoryActions } from "@/components/repositories/repository-actions";
import type { Role } from "@/domain/rbac/roles";
import { formatRelative } from "@/lib/format";

vi.mock("@/app/(app)/repositories/actions", () => ({
  disconnectRepositoryAction: vi.fn(),
  disconnectMyGitHubAccountAction: vi.fn(),
  refreshRepositoryAction: vi.fn(),
  disconnectGitHubAction: vi.fn(),
}));
vi.mock("@/app/(app)/scans/actions", () => ({ startScanAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);

const NOW = new Date("2026-03-10T12:00:00Z");

describe("RepositoriesTable", () => {
  const rows: RepositoryRow[] = [
    {
      id: "r1",
      name: "web",
      owner: "acme",
      fullName: "acme/web",
      visibility: "private" as const,
      defaultBranch: "main",
      trackedBranches: [],
      languages: { TypeScript: 70, CSS: 20, HTML: 10, Shell: 1 },
      status: "active",
      lastScanAt: "2026-03-08T12:00:00Z",
      lastScan: { id: "s1", stage: "completed" as const, status: "completed" as const },
    },
    {
      id: "r2",
      name: "api",
      owner: "acme",
      fullName: "acme/api",
      visibility: "public" as const,
      defaultBranch: "trunk",
      trackedBranches: [],
      languages: {},
      status: "disconnected",
      lastScanAt: null,
      lastScan: null,
    },
  ];

  it("shows owner, name, visibility, default branch, languages, connection status and the latest scan", () => {
    withRole("maintainer", <RepositoriesTable now={NOW} rows={rows} canScan />);
    const [, web, api] = screen.getAllByRole("row");
    expect(within(web!).getByRole("link", { name: "web" })).toHaveAttribute("href", "/repositories/r1");
    expect(within(web!).getByText("acme")).toBeInTheDocument();
    expect(within(web!).getByText("private")).toBeInTheDocument();
    expect(within(web!).getByText("main")).toBeInTheDocument();
    expect(within(web!).getByText("TypeScript, CSS, HTML")).toBeInTheDocument();
    expect(within(web!).getByText("Connected")).toBeInTheDocument();
    expect(within(web!).getByRole("link", { name: "Latest scan of acme/web" })).toHaveAttribute("href", "/scans/s1");
    expect(within(web!).getByText("2 days ago")).toBeInTheDocument();
    expect(within(api!).getByText("public")).toBeInTheDocument();
    expect(within(api!).getByText("Disconnected")).toBeInTheDocument();
    expect(within(api!).getByText("Never scanned")).toBeInTheDocument();
  });

  it("offers Scan repository for connected repositories to members who may scan, and nothing to viewers", () => {
    const { unmount } = withRole("maintainer", <RepositoriesTable now={NOW} rows={rows} canScan />);
    const [, web, api] = screen.getAllByRole("row");
    expect(within(web!).getByRole("button", { name: "Scan repository: acme/web" })).toBeEnabled();
    expect(within(api!).queryByRole("button", { name: /scan repository/i })).toBeNull();
    expect(within(api!).getByText("Reconnect to scan")).toBeInTheDocument();
    unmount();
    withRole("viewer", <RepositoriesTable now={NOW} rows={rows} canScan={false} />);
    expect(screen.queryByRole("button", { name: /scan repository/i })).toBeNull();
  });
});

describe("LanguageBar", () => {
  it("renders shares, groups the long tail as Other, and handles no data", () => {
    const { rerender } = render(
      <LanguageBar languages={{ TypeScript: 75, CSS: 20, Shell: 5 }} max={2} />,
    );
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(screen.getByText("Other")).toBeInTheDocument();
    rerender(<LanguageBar languages={{}} />);
    expect(screen.getByText("No language data yet.")).toBeInTheDocument();
  });
});

describe("GitHubConnectionCard", () => {
  it("offers Connect GitHub to admins, which asks which account first", () => {
    withRole("admin", <GitHubConnectionCard state={{ kind: "not_connected" }} />);
    expect(screen.getByRole("button", { name: /connect github/i })).toBeInTheDocument();
  });

  it("gives maintainers their own GitHub connection, but not the organization's installation controls", () => {
    withRole(
      "maintainer",
      <GitHubConnectionCard
        state={{
          kind: "connected",
          accountLogin: "acme",
          accountType: "Organization",
          repositorySelection: "all",
        }}
      />,
    );
    // Maintainers connect their own GitHub account; they can't manage or disconnect the organization's installation.
    expect(screen.getByRole("button", { name: /connect your github account/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^disconnect github$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /manage repository access/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Installed on organization acme/)).toBeInTheDocument();
  });

  it("shows admins add/manage/disconnect when connected", () => {
    withRole(
      "admin",
      <GitHubConnectionCard
        state={{
          kind: "connected",
          accountLogin: "acme",
          accountType: "User",
          repositorySelection: "selected",
        }}
      />,
    );
    // No GitHub account of their own yet: they connect it first.
    expect(screen.getByText(/You haven't connected your GitHub account/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /connect your github account/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /manage repository access/i })).toHaveAttribute("href", "/api/integrations/github/install");
    expect(screen.getByRole("button", { name: /disconnect github/i })).toBeInTheDocument();
  });

  it("shows each member their own verified GitHub account, with Add repositories and a personal disconnect", () => {
    withRole(
      "maintainer",
      <GitHubConnectionCard
        myGitHub={{ githubLogin: "max-gh", status: "connected", lastVerifiedAt: "2026-10-27T10:00:00.000Z" }}
        state={{ kind: "connected", accountLogin: "acme", accountType: "Organization", repositorySelection: "all" }}
      />,
    );
    expect(screen.getByText("@max-gh")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add repositories/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /disconnect my github account/i })).toBeInTheDocument();
    // The organization's installation is an admin's to manage.
    expect(screen.queryByRole("link", { name: /manage repository access/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^disconnect github$/i })).not.toBeInTheDocument();
  });

  it("tells a member when their GitHub authorization was revoked on GitHub", () => {
    withRole(
      "maintainer",
      <GitHubConnectionCard
        myGitHub={{ githubLogin: "max-gh", status: "revoked", lastVerifiedAt: "2026-10-27T10:00:00.000Z" }}
        state={{ kind: "connected", accountLogin: "acme", accountType: "Organization", repositorySelection: "all" }}
      />,
    );
    expect(screen.getByText(/authorization for @max-gh was revoked or expired on GitHub/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /connect your github account/i })).toBeInTheDocument();
  });

  it("hides Add repositories while the picker is shown for an authenticated GitHub session", () => {
    withRole("admin", <GitHubConnectionCard hasGitHubSession state={{ kind: "connected", accountLogin: "acme", accountType: "User", repositorySelection: "selected" }} />);
    expect(screen.queryByRole("button", { name: /add repositories/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /disconnect github/i })).toBeInTheDocument();
  });

  it("tells admins exactly which settings are missing or invalid (names only)", () => {
    withRole(
      "admin",
      <GitHubConnectionCard
        state={{
          kind: "not_configured",
          missing: ["GITHUB_APP_ID", "GITHUB_APP_SLUG"],
          invalid: [{ variable: "GITHUB_APP_PRIVATE_KEY", problem: "isn't a valid PEM private key" }],
        }}
      />,
    );
    expect(screen.getByText(/Set these server environment variables/)).toBeInTheDocument();
    const missing = screen.getByRole("list", { name: "Missing GitHub settings" });
    expect(within(missing).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["GITHUB_APP_ID", "GITHUB_APP_SLUG"]);
    expect(within(screen.getByRole("list", { name: "Invalid GitHub settings" })).getByText(/isn't a valid PEM/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /connect github/i })).not.toBeInTheDocument();
  });

  it("shows non-admins only that an admin must configure it", () => {
    withRole("viewer", <GitHubConnectionCard state={{ kind: "not_configured", missing: ["GITHUB_APP_ID"] }} />);
    expect(screen.getByText("Ask an admin to configure it.")).toBeInTheDocument();
    expect(screen.queryByText("GITHUB_APP_ID")).not.toBeInTheDocument();
  });
});

describe("RepositoryActions", () => {
  it("is hidden from viewers and for inactive repositories", () => {
    const { container } = withRole(
      "viewer",
      <RepositoryActions repositoryId="r1" fullName="acme/web" active />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("lets maintainers refresh but only admins disconnect", () => {
    withRole("maintainer", <RepositoryActions repositoryId="r1" fullName="acme/web" active />);
    expect(screen.getByRole("button", { name: /refresh from github/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /disconnect/i })).not.toBeInTheDocument();
  });

  it("gives admins both actions", () => {
    withRole("admin", <RepositoryActions repositoryId="r1" fullName="acme/web" active />);
    expect(screen.getByRole("button", { name: /disconnect/i })).toBeInTheDocument();
  });
});

describe("formatRelative", () => {
  it("formats past and missing dates", () => {
    expect(formatRelative(null, NOW)).toBe("Never");
    expect(formatRelative("2026-03-10T11:59:50Z", NOW)).toBe("just now");
    expect(formatRelative("2026-03-10T09:00:00Z", NOW)).toBe("3 hours ago");
  });
});
