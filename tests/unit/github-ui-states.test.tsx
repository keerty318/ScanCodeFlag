import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setTrackedBranchesAction } from "@/app/(app)/repositories/actions";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { BranchesTable } from "@/components/repositories/branches-table";
import { GitHubConnectionCard } from "@/components/repositories/github-connection-card";
import type { Role } from "@/domain/rbac/roles";
import { toast } from "sonner";

vi.mock("@/app/(app)/repositories/actions", () => ({
  disconnectGitHubAction: vi.fn(),
  disconnectMyGitHubAccountAction: vi.fn(),
  setTrackedBranchesAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);
const save = vi.mocked(setTrackedBranchesAction);

beforeEach(() => {
  save.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("GitHubConnectionCard states", () => {
  it("shows who authorized a connected installation", () => {
    withRole(
      "viewer",
      <GitHubConnectionCard
        state={{
          kind: "connected",
          accountLogin: "oscar-corp",
          accountType: "Organization",
          repositorySelection: "selected",
          authorizedBy: "oscar-gh",
        }}
      />,
    );
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(
      screen.getByText(/organization oscar-corp · selected repositories · authorized by @oscar-gh/),
    ).toBeInTheDocument();
  });

  it("explains a disconnected or uninstalled installation and offers admins a reconnect", () => {
    withRole(
      "admin",
      <GitHubConnectionCard state={{ kind: "disconnected", accountLogin: "ada-gh" }} />,
    );
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
    expect(screen.getByText(/uninstalled on GitHub/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reconnect github/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add repositor/i })).not.toBeInTheDocument();
  });

  it("explains a suspension; non-admins are told to ask an admin", () => {
    withRole(
      "maintainer",
      <GitHubConnectionCard state={{ kind: "suspended", accountLogin: "ada-gh" }} />,
    );
    expect(screen.getByText("Suspended")).toBeInTheDocument();
    expect(screen.getByText(/Unsuspend it in GitHub/)).toBeInTheDocument();
    expect(screen.getByText("Ask an admin to reconnect GitHub.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /github/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /github/i })).not.toBeInTheDocument();
  });
});

describe("BranchesTable", () => {
  const rows = [
    { name: "main", commitSha: "c".repeat(40), protected: true },
    { name: "develop", commitSha: "d".repeat(40), protected: false },
    { name: "feature/x", commitSha: "e".repeat(40), protected: false },
  ];

  it("is read-only when not editable", () => {
    withRole(
      "viewer",
      <BranchesTable
        repositoryId="r1"
        defaultBranch="main"
        trackedBranches={["develop"]}
        rows={rows}
        editable={false}
      />,
    );
    expect(screen.getByText("Default")).toBeInTheDocument();
    expect(screen.getByText("Tracked")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save branches/i })).not.toBeInTheDocument();
  });

  it("saves the chosen branches through the server and shows its answer", async () => {
    save.mockResolvedValue({ ok: true, data: { trackedBranches: ["develop", "feature/x"] } });
    withRole(
      "admin",
      <BranchesTable
        repositoryId="r1"
        defaultBranch="main"
        trackedBranches={["develop"]}
        rows={rows}
        editable
      />,
    );
    const saveButton = screen.getByRole("button", { name: /save branches/i });
    expect(saveButton).toBeDisabled();
    expect(screen.queryByRole("checkbox", { name: "Track main" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox", { name: "Track feature/x" }));
    expect(saveButton).toBeEnabled();
    await userEvent.click(saveButton);
    expect(save).toHaveBeenCalledWith({
      orgId: "org1",
      repositoryId: "r1",
      branches: ["develop", "feature/x"],
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Tracking 3 branches"));
  });

  it("reports a refusal from the server", async () => {
    save.mockResolvedValue({
      ok: false,
      error: {
        code: "invalid-argument",
        message: 'Branch "feature/x" doesn\'t exist in ada-gh/shop.',
      },
    });
    withRole(
      "admin",
      <BranchesTable
        repositoryId="r1"
        defaultBranch="main"
        trackedBranches={[]}
        rows={rows}
        editable
      />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Track feature/x" }));
    await userEvent.click(screen.getByRole("button", { name: /save branches/i }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Branch "feature/x" doesn\'t exist in ada-gh/shop.'),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});
