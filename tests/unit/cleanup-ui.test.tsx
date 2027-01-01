import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { acceptCleanupAction, proposeCleanupAction, rejectCleanupAction } from "@/app/(app)/cleanup/actions";
import { CleanupStatusBadge } from "@/components/cleanup/badges";
import { AcceptCleanupButton, RejectCleanupButton } from "@/components/cleanup/cleanup-actions";
import { CodeFindingsTable } from "@/components/cleanup/code-findings-table";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import type { Role } from "@/domain/rbac/roles";
import type { CodeFindingView } from "@/lib/cleanup/view";
import { toast } from "sonner";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));
vi.mock("@/app/(app)/cleanup/actions", () => ({
  proposeCleanupAction: vi.fn(),
  acceptCleanupAction: vi.fn(),
  rejectCleanupAction: vi.fn(),
  explainCodeFindingAction: vi.fn(),
  reopenCodeFindingAction: vi.fn(),
  syncCleanupPullRequestAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) => render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);

const row = (over: Partial<CodeFindingView>): CodeFindingView => ({
  id: "c1",
  kind: "unused_declaration",
  kindLabel: "Unused function or constant",
  repositoryId: "r1",
  repositoryFullName: "acme/web",
  branch: "main",
  commitSha: "c".repeat(40),
  scanId: "s1",
  filePath: "src/money.ts",
  symbol: "legacyFormat",
  startLine: 8,
  endLine: 10,
  language: "typescript",
  evidence: "strong",
  confidence: 0.92,
  actionable: true,
  proposedAction: "remove_declaration",
  proposedActionLabel: "Delete the declaration",
  reviewOnlyReason: null,
  reasons: [],
  risks: [],
  related: [],
  snippet: "",
  status: "open",
  rejectionReason: null,
  resolution: null,
  symbolKind: "function",
  checked: [],
  deletionRisk: "low",
  isUsed: false,
  referenceCount: 0,
  aiSummary: null,
  updatedAt: "2026-03-01T00:00:00.000Z",
  ...over,
});

beforeEach(() => {
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  push.mockReset();
});

describe("AcceptCleanupButton", () => {
  const props = { patchId: "p1", summary: "1 deletion in 1 file.", baseBranch: "main", baseCommitSha: "c".repeat(40), repositoryFullName: "acme/web" };

  it("requires confirming the review, explains that main isn't changed, and reports the real outcome", async () => {
    vi.mocked(acceptCleanupAction).mockResolvedValue({ ok: true, data: { pullRequestId: "pr1", status: "open", externalUrl: "https://github.com/acme/web/pull/7", created: true, error: null } });
    withRole("maintainer", <AcceptCleanupButton {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /accept and create pull request/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("main itself isn't changed");
    const confirm = within(dialog).getByRole("button", { name: /create pull request/i });
    expect(confirm).toBeDisabled();
    await userEvent.click(within(dialog).getByLabelText(/I reviewed every deletion/));
    await userEvent.click(confirm);
    expect(acceptCleanupAction).toHaveBeenCalledWith({ orgId: "org1", patchId: "p1", reviewedDiff: true });
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Pull request opened/));
  });

  it("never shows success when the pull request failed or the proposal went stale", async () => {
    vi.mocked(acceptCleanupAction).mockResolvedValue({ ok: true, data: { pullRequestId: "pr1", status: "failed", externalUrl: null, created: false, error: { code: "GITHUB_ERROR", message: "Validation Failed" } } });
    withRole("maintainer", <AcceptCleanupButton {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /accept and create pull request/i }));
    await userEvent.click(screen.getByLabelText(/I reviewed every deletion/));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /create pull request/i }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/wasn't created: Validation Failed/));
  });

  it("is hidden from viewers", () => {
    const { container } = withRole("viewer", <AcceptCleanupButton {...props} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("RejectCleanupButton", () => {
  it("explains that nothing on GitHub changes and sends the optional reason", async () => {
    vi.mocked(rejectCleanupAction).mockResolvedValue({ ok: true, data: { closedPullRequest: false } });
    withRole("maintainer", <RejectCleanupButton patchId="p1" hasOpenPullRequest={false} />);
    await userEvent.click(screen.getByRole("button", { name: /reject/i }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Nothing was changed in the repository");
    await userEvent.type(screen.getByLabelText(/Reason/), "Used by plugins");
    await userEvent.click(screen.getByRole("button", { name: /reject cleanup/i }));
    expect(rejectCleanupAction).toHaveBeenCalledWith({ orgId: "org1", patchId: "p1", reason: "Used by plugins" });
    expect(toast.success).toHaveBeenCalledWith("Rejected. Nothing changed on GitHub.");
  });

  it("says the open pull request will be closed without merging", async () => {
    withRole("maintainer", <RejectCleanupButton patchId="p1" hasOpenPullRequest />);
    await userEvent.click(screen.getByRole("button", { name: /reject/i }));
    expect(screen.getByRole("dialog")).toHaveTextContent("closed without merging");
  });
});

describe("CodeFindingsTable", () => {
  it("only lets open findings with strong evidence be selected, and proposes them together", async () => {
    vi.mocked(proposeCleanupAction).mockResolvedValue({ ok: true, data: { patchId: "p9", status: "ready" } });
    withRole(
      "maintainer",
      <CodeFindingsTable
        emptyTitle="none"
        emptyDescription="none"
        rows={[row({ id: "a" }), row({ id: "b", symbol: "started", actionable: false, proposedAction: "review_only" }), row({ id: "c", symbol: "old", status: "rejected" }), row({ id: "d", symbol: "tmp" })]}
      />,
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(screen.getByText("Review only")).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText("Select Unused function or constant legacyFormat"));
    await userEvent.click(screen.getByLabelText("Select Unused function or constant tmp"));
    await userEvent.click(screen.getByRole("button", { name: /preview deletion of 2/i }));
    expect(proposeCleanupAction).toHaveBeenCalledWith({ orgId: "org1", codeFindingIds: ["a", "d"] });
    expect(push).toHaveBeenCalledWith("/cleanup/a?proposal=p9");
  });

  it("shows the given empty state", () => {
    withRole("viewer", <CodeFindingsTable rows={[]} emptyTitle="No unused code was found" emptyDescription="Nothing to do." />);
    expect(screen.getByText("No unused code was found")).toBeInTheDocument();
  });
});

describe("CleanupStatusBadge", () => {
  it("labels each state plainly", () => {
    const { rerender } = render(<CleanupStatusBadge status="pr_open" />);
    expect(screen.getByText("Pull request opened")).toBeInTheDocument();
    rerender(<CleanupStatusBadge status="stale" />);
    expect(screen.getByText("Stale: the repository changed")).toBeInTheDocument();
    rerender(<CleanupStatusBadge status="merged" />);
    expect(screen.getByText("Merged")).toBeInTheDocument();
    for (const [status, label] of [
      ["accepted", "Approved: creating the cleanup branch"],
      ["committed", "Committed to cleanup branch"],
      ["ready_to_merge", "Ready to merge"],
      ["merge_blocked", "Merge blocked"],
      ["rejected", "Rejected"],
    ] as const) {
      rerender(<CleanupStatusBadge status={status} />);
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});
