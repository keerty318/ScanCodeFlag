import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPullRequestAction,
  retryPullRequestAction,
  syncPullRequestAction,
} from "@/app/(app)/pull-requests/actions";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { CreatePullRequestButton } from "@/components/pull-requests/pull-request-actions";
import { PullRequestsTable } from "@/components/pull-requests/pull-requests-table";
import type { Role } from "@/domain/rbac/roles";
import { safeExternalUrl, type PullRequestView } from "@/lib/pull-requests/view";

vi.mock("@/app/(app)/pull-requests/actions", () => ({
  createPullRequestAction: vi.fn(),
  retryPullRequestAction: vi.fn(),
  syncPullRequestAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);
const NOW = new Date("2026-09-01T12:00:00Z");

const base: PullRequestView = {
  id: "pr-p1",
  title: "chore(flags): remove stale feature flag new_checkout",
  flagKey: "new_checkout",
  findingId: "f1",
  repositoryId: "r1",
  repositoryFullName: "acme/web",
  baseBranch: "main",
  headBranch: "ffm/cleanup-new-checkout-p1",
  headCommitSha: "abc1234def5678",
  filesChanged: ["src/checkout.ts"],
  status: "open",
  externalNumber: 41,
  externalUrl: "https://github.com/acme/web/pull/41",
  error: null,
  attempts: 1,
  approvedBy: "u1",
  createdAt: "2026-09-01T11:00:00.000Z",
  updatedAt: "2026-09-01T11:30:00.000Z",
  mergedAt: null,
  closedAt: null,
  lastSyncedAt: null,
  kind: "flag",
  codeFindingIds: [],
  checks: null,
};

beforeEach(() => {
  vi.mocked(createPullRequestAction)
    .mockReset()
    .mockResolvedValue({
      ok: true,
      data: {
        pullRequestId: "pr-p1",
        status: "open",
        externalUrl: base.externalUrl,
        created: true,
        error: null,
      },
    });
  vi.mocked(retryPullRequestAction)
    .mockReset()
    .mockResolvedValue({
      ok: true,
      data: {
        pullRequestId: "pr-p1",
        status: "open",
        externalUrl: base.externalUrl,
        created: true,
        error: null,
      },
    });
  vi.mocked(syncPullRequestAction)
    .mockReset()
    .mockResolvedValue({ ok: true, data: { status: "merged", changed: true } });
});

describe("PullRequestsTable", () => {
  it("shows repository, branch, commit, PR link and status", () => {
    withRole("viewer", <PullRequestsTable rows={[base]} now={NOW} />);
    const [, row] = screen.getAllByRole("row");
    expect(within(row!).getByRole("link", { name: "new_checkout" })).toHaveAttribute(
      "href",
      "/findings/f1",
    );
    expect(within(row!).getByText(/acme\/web · 1 file/)).toBeInTheDocument();
    expect(within(row!).getByText("Open")).toBeInTheDocument();
    const link = within(row!).getByRole("link", { name: /#41/ });
    expect(link).toHaveAttribute("href", "https://github.com/acme/web/pull/41");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(row!).getByText("ffm/cleanup-new-checkout-p1 → main")).toBeInTheDocument();
    expect(within(row!).getByText("abc1234")).toBeInTheDocument();
    expect(within(row!).queryByRole("button")).not.toBeInTheDocument(); // viewers can't sync
  });

  it("offers sync to maintainers and retry for failed PRs, but not after the base changed", async () => {
    withRole(
      "maintainer",
      <PullRequestsTable
        rows={[
          base,
          {
            ...base,
            id: "pr-p2",
            status: "failed",
            externalNumber: null,
            externalUrl: null,
            error: { code: "PROVIDER_502", message: "GitHub is having trouble." },
          },
          {
            ...base,
            id: "pr-p3",
            status: "failed",
            externalNumber: null,
            externalUrl: null,
            error: { code: "BASE_CHANGED", message: "src/checkout.ts changed on main." },
          },
        ]}
        now={NOW}
      />,
    );
    const [, open, failed, stale] = screen.getAllByRole("row");
    await userEvent.click(within(open!).getByRole("button", { name: /refresh status/i }));
    expect(syncPullRequestAction).toHaveBeenCalledWith({ orgId: "org1", pullRequestId: "pr-p1" });
    expect(within(failed!).getByText("GitHub is having trouble.")).toBeInTheDocument();
    await userEvent.click(within(failed!).getByRole("button", { name: /retry/i }));
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Retry" }),
    );
    expect(retryPullRequestAction).toHaveBeenCalledWith({ orgId: "org1", pullRequestId: "pr-p2" });
    expect(within(stale!).queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("shows an empty state", () => {
    withRole("viewer", <PullRequestsTable rows={[]} />);
    expect(screen.getByText("No cleanup pull requests")).toBeInTheDocument();
  });

  it("never renders non-https provider links", () => {
    expect(safeExternalUrl("https://github.com/x")).toBe("https://github.com/x");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("http://github.com/x")).toBeNull();
    expect(safeExternalUrl("not a url")).toBeNull();
    withRole(
      "viewer",
      <PullRequestsTable rows={[{ ...base, externalUrl: "javascript:alert(1)" }]} />,
    );
    expect(screen.queryByRole("link", { name: /#41/ })).not.toBeInTheDocument();
  });
});

describe("CreatePullRequestButton (explicit approval)", () => {
  const button = (
    <CreatePullRequestButton
      patchId="p1"
      flagKey="new_checkout"
      repositoryFullName="acme/web"
      baseBranch="main"
      files={["src/checkout.ts"]}
    />
  );

  it("is hidden from viewers", () => {
    withRole("viewer", button);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("requires ticking the approval and typing the flag key before anything is sent", async () => {
    withRole("maintainer", button);
    await userEvent.click(screen.getByRole("button", { name: /create pull request/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/creates a branch in/)).toHaveTextContent("acme/web");
    const confirm = within(dialog).getByRole("button", { name: "Create pull request" });
    expect(confirm).toBeDisabled();

    await userEvent.type(within(dialog).getByLabelText(/to confirm/), "new_checkout");
    expect(confirm).toBeDisabled(); // approval box not ticked
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: /I approve creating this pull request/ }),
    );
    await userEvent.clear(within(dialog).getByLabelText(/to confirm/));
    await userEvent.type(within(dialog).getByLabelText(/to confirm/), "new-checkout");
    expect(confirm).toBeDisabled(); // wrong key
    expect(createPullRequestAction).not.toHaveBeenCalled();

    await userEvent.clear(within(dialog).getByLabelText(/to confirm/));
    await userEvent.type(within(dialog).getByLabelText(/to confirm/), "new_checkout");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /draft/i }));
    await userEvent.click(confirm);
    expect(createPullRequestAction).toHaveBeenCalledWith({
      orgId: "org1",
      patchId: "p1",
      approve: true,
      confirmFlagKey: "new_checkout",
      draft: true,
    });
  });
});
