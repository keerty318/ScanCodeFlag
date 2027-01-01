import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptPullRequestAction,
  declinePullRequestAction,
} from "@/app/(app)/pull-requests/actions";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import {
  AcceptPullRequestButton,
  DeclinePullRequestButton,
} from "@/components/pull-requests/pull-request-actions";
import type { Role } from "@/domain/rbac/roles";
import { toast } from "sonner";

vi.mock("@/app/(app)/pull-requests/actions", () => ({
  acceptPullRequestAction: vi.fn(),
  declinePullRequestAction: vi.fn(),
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
const props = {
  pullRequestId: "pr-1",
  flagKey: "new_checkout",
  externalNumber: 101,
  baseBranch: "main",
  headCommitSha: "a".repeat(40),
};
const accept = vi.mocked(acceptPullRequestAction);
const decline = vi.mocked(declinePullRequestAction);

beforeEach(() => {
  accept.mockReset();
  decline.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("Accept and merge", () => {
  it("is hidden from viewers", () => {
    withRole("viewer", <AcceptPullRequestButton {...props} />);
    expect(screen.queryByRole("button", { name: /accept and merge/i })).not.toBeInTheDocument();
  });

  it("needs the confirmation and the typed flag key, then reports GitHub's confirmed merge", async () => {
    accept.mockResolvedValue({
      ok: true,
      data: {
        status: "merged",
        merged: true,
        mergeCommitSha: "b".repeat(40),
        alreadyMerged: false,
      },
    });
    withRole("maintainer", <AcceptPullRequestButton {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /accept and merge/i }));
    expect(screen.getByText(/merges only commit/)).toHaveTextContent("aaaaaaa");
    const merge = screen.getByRole("button", { name: "Merge" });
    expect(merge).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.type(screen.getByLabelText(/to confirm/), "new_checkout");
    await userEvent.selectOptions(screen.getByLabelText("Merge method"), "merge");
    expect(merge).toBeEnabled();
    await userEvent.click(merge);
    await waitFor(() =>
      expect(accept).toHaveBeenCalledWith({
        orgId: "org1",
        pullRequestId: "pr-1",
        approve: true,
        confirmFlagKey: "new_checkout",
        mergeMethod: "merge",
      }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Merged as bbbbbbb"));
  });

  it("shows GitHub's refusal and claims nothing", async () => {
    accept.mockResolvedValue({
      ok: false,
      error: { code: "conflict", message: "GitHub's branch protection blocks the merge." },
    });
    withRole("maintainer", <AcceptPullRequestButton {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /accept and merge/i }));
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.type(screen.getByLabelText(/to confirm/), "new_checkout");
    await userEvent.click(screen.getByRole("button", { name: "Merge" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("GitHub's branch protection blocks the merge."),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("Decline", () => {
  it("requires a reason and closes on GitHub by default", async () => {
    decline.mockResolvedValue({
      ok: true,
      data: { status: "closed", closedOnGitHub: true, alreadyDeclined: false },
    });
    withRole("maintainer", <DeclinePullRequestButton pullRequestId="pr-1" externalNumber={101} />);
    await userEvent.click(screen.getByRole("button", { name: /^decline$/i }));
    const confirm = screen.getAllByRole("button", { name: /^decline$/i }).at(-1)!;
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Reason"), "Not now");
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(decline).toHaveBeenCalledWith({
        orgId: "org1",
        pullRequestId: "pr-1",
        confirm: true,
        closeOnGitHub: true,
        reason: "Not now",
      }),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Declined and closed on GitHub"),
    );
  });

  it("can leave the PR open on GitHub", async () => {
    decline.mockResolvedValue({
      ok: true,
      data: { status: "open", closedOnGitHub: false, alreadyDeclined: false },
    });
    withRole("maintainer", <DeclinePullRequestButton pullRequestId="pr-1" externalNumber={101} />);
    await userEvent.click(screen.getByRole("button", { name: /^decline$/i }));
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.type(screen.getByLabelText("Reason"), "Discuss first");
    await userEvent.click(screen.getAllByRole("button", { name: /^decline$/i }).at(-1)!);
    await waitFor(() =>
      expect(decline).toHaveBeenCalledWith(expect.objectContaining({ closeOnGitHub: false })),
    );
  });
});
