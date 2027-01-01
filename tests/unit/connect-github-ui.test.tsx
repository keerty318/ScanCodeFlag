import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelGitHubInstallationChoiceAction,
  chooseGitHubInstallationAction,
  endGitHubUserSessionAction,
  importGitHubRepositoriesAction,
  listGitHubUserRepositoriesAction,
} from "@/app/(app)/repositories/actions";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { ConnectGitHubDialog } from "@/components/repositories/connect-github-dialog";
import { GitHubInstallationChooser } from "@/components/repositories/github-installation-chooser";
import { GitHubRepositoryPicker } from "@/components/repositories/github-repository-picker";
import type { AvailableRepository } from "@/domain/integrations/integration-service";
import { UnrecognizedActionError } from "next/dist/client/components/unrecognized-action-error";
import { toast } from "sonner";

const refresh = vi.fn();
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ push: vi.fn(), refresh }) }));
vi.mock("@/app/(app)/repositories/actions", () => ({
  listGitHubUserRepositoriesAction: vi.fn(),
  importGitHubRepositoriesAction: vi.fn(),
  endGitHubUserSessionAction: vi.fn(),
  chooseGitHubInstallationAction: vi.fn(),
  cancelGitHubInstallationChoiceAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const list = vi.mocked(listGitHubUserRepositoriesAction);
const importRepos = vi.mocked(importGitHubRepositoriesAction);
const endSession = vi.mocked(endGitHubUserSessionAction);
const choose = vi.mocked(chooseGitHubInstallationAction);
const cancelChoice = vi.mocked(cancelGitHubInstallationChoiceAction);

const workspace: WorkspaceValue = {
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role: "admin" },
  organizations: [{ id: "org1", name: "Acme", role: "admin" }],
};
const renderIn = (ui: React.ReactNode) => render(<WorkspaceProvider value={workspace}>{ui}</WorkspaceProvider>);

const repo = (name: string, extra: Partial<AvailableRepository> = {}): AvailableRepository => ({
  externalId: `id-${name}`,
  owner: "ada-gh",
  name,
  fullName: `ada-gh/${name}`,
  url: `https://github.com/ada-gh/${name}`,
  defaultBranch: "main",
  visibility: "public",
  primaryLanguage: "TypeScript",
  archived: false,
  description: null,
  updatedAt: null,
  repositoryId: `github_ada-gh_${name}`,
  connected: false,
  ...extra,
});
const page = (items: AvailableRepository[], nextPage: number | null = null, totalCount = items.length) => ({ ok: true as const, data: { items, nextPage, totalCount, githubLogin: "ada-gh" } });

const originalLocation = window.location;
const assign = vi.fn();
beforeEach(() => {
  assign.mockReset();
  Object.defineProperty(window, "location", { configurable: true, value: { ...originalLocation, origin: "https://flags.example.com", assign } });
  list.mockReset();
  importRepos.mockReset();
  endSession.mockReset().mockResolvedValue({ ok: true, data: undefined } as never);
  choose.mockReset().mockResolvedValue({ ok: true, data: undefined } as never);
  cancelChoice.mockReset().mockResolvedValue({ ok: true, data: undefined } as never);
  refresh.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

afterAll(() => {
  Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
});

describe("Connect your GitHub account", () => {
  async function open() {
    const user = userEvent.setup();
    renderIn(<ConnectGitHubDialog triggerLabel="Connect GitHub" />);
    await user.click(screen.getByRole("button", { name: /connect github/i }));
    return { user, dialog: screen.getByRole("dialog", { name: "Connect your GitHub account" }) };
  }

  it("asks for nothing: no username, email or password field, just what will happen on GitHub", async () => {
    const { dialog } = await open();
    expect(within(dialog).queryAllByRole("textbox")).toHaveLength(0);
    expect(within(dialog).queryByLabelText(/password|email|username/i)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/never enter your GitHub password here/)).toBeInTheDocument();
    expect(within(dialog).getByText(/install it on your account or on an organization you manage/)).toBeInTheDocument();
  });

  it("continues to the server's authorize route (never to GitHub directly)", async () => {
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole("button", { name: /continue with github/i }));
    // A full-page navigation to the server route (same origin), which signs the state and redirects to GitHub.
    expect(assign).toHaveBeenCalledWith("https://flags.example.com/api/integrations/github/authorize");
  });
});

describe("Choosing a GitHub App installation", () => {
  const candidates = [
    { id: "111", accountLogin: "ada-gh" },
    { id: "222", accountLogin: "acme" },
  ];

  it("lists the installations GitHub reported, marks the user's own account, and sends only the chosen id", async () => {
    const user = userEvent.setup();
    renderIn(<GitHubInstallationChooser githubLogin="ada-gh" candidates={candidates} />);
    const list = screen.getByRole("list", { name: "GitHub App installations" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("(your account)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Use the installation on acme" }));
    await waitFor(() => expect(choose).toHaveBeenCalledWith({ orgId: "org1", installationId: "222" }));
    expect(toast.success).toHaveBeenCalled();
  });

  it("a stale page asks for a reload instead of throwing", async () => {
    choose.mockRejectedValueOnce(new UnrecognizedActionError("not found"));
    const user = userEvent.setup();
    renderIn(<GitHubInstallationChooser githubLogin="ada-gh" candidates={candidates} />);
    await user.click(screen.getByRole("button", { name: "Use the installation on ada-gh" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("ScanCodeFlag was updated since this page was opened. Reload the page and try again."));
    expect(screen.getByRole("button", { name: "Use the installation on ada-gh" })).toBeEnabled();
  });

  it("shows the server's refusal, offers installing elsewhere, and cancels", async () => {
    choose.mockResolvedValueOnce({ ok: false, error: { code: "permission-denied", message: "That installation isn't one your GitHub account can access." } });
    const user = userEvent.setup();
    renderIn(<GitHubInstallationChooser githubLogin="ada-gh" candidates={candidates} />);
    await user.click(screen.getByRole("button", { name: "Use the installation on ada-gh" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That installation isn't one your GitHub account can access."));
    expect(screen.getByRole("link", { name: "Install on another account" })).toHaveAttribute("href", "/api/integrations/github/install");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelChoice).toHaveBeenCalledWith({ orgId: "org1" }));
  });
});

describe("Choosing repositories as the authenticated GitHub user", () => {
  it("shows the authenticated account and lists the repositories it can import, private ones marked", async () => {
    list.mockResolvedValue(page([repo("shop", { visibility: "private" }), repo("blog", { connected: true }), repo("old", { archived: true })]));
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    expect(screen.getByText("@ada-gh")).toBeInTheDocument();
    // Nothing typed is compared: no "account you entered" confirmation or mismatch screen.
    expect(screen.queryByText(/account you entered/)).not.toBeInTheDocument();
    const shop = await screen.findByLabelText(/ada-gh\/shop/);
    expect(within(shop.closest("li")!).getByLabelText("Private")).toBeInTheDocument();
    expect(screen.getByLabelText(/ada-gh\/blog/)).toBeDisabled();
    expect(screen.getByLabelText(/ada-gh\/blog/)).toBeChecked();
    expect(screen.getByText(/Already connected/)).toBeInTheDocument();
    expect(screen.getByLabelText(/ada-gh\/old/)).toBeDisabled();
    expect(list).toHaveBeenCalledWith({ orgId: "org1", page: 1 });
  });

  it("explains an account with no accessible repositories", async () => {
    list.mockResolvedValue(page([]));
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    expect(await screen.findByText(/@ada-gh can't access any repositories through the GitHub App installation/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /import selected/i })).toBeDisabled();
  });

  it("pages through results and shows listing errors", async () => {
    list.mockResolvedValueOnce(page([repo("a")], 2, 2)).mockResolvedValueOnce(page([repo("b")], null, 2));
    const user = userEvent.setup();
    const { unmount } = renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    await user.click(await screen.findByRole("button", { name: /load more \(1 of 2\)/i }));
    expect(await screen.findByLabelText(/ada-gh\/b/)).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith({ orgId: "org1", page: 2 });
    expect(screen.queryByRole("button", { name: /load more/i })).not.toBeInTheDocument();
    unmount();

    list.mockResolvedValue({ ok: false, error: { code: "unavailable", message: "GitHub is unavailable right now. Try again shortly." } });
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    expect(await screen.findByText("GitHub is unavailable right now. Try again shortly.")).toBeInTheDocument();
  });

  it("imports the selection and reports each repository the server refused", async () => {
    list.mockResolvedValue(page([repo("shop"), repo("blog"), repo("api")]));
    importRepos.mockResolvedValue({
      ok: true,
      data: {
        results: [
          { fullName: "ada-gh/shop", status: "imported", repositoryId: "github_ada-gh_shop" },
          { fullName: "ada-gh/api", status: "failed", message: "The GitHub App installation can't access ada-gh/api." },
        ],
      },
    } as never);
    const user = userEvent.setup();
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    await user.click(await screen.findByLabelText(/ada-gh\/shop/));
    await user.click(screen.getByLabelText(/ada-gh\/api/));
    await user.click(screen.getByRole("button", { name: "Import selected repositories (2)" }));
    await waitFor(() => expect(importRepos).toHaveBeenCalledWith({ orgId: "org1", repositories: [{ owner: "ada-gh", name: "shop" }, { owner: "ada-gh", name: "api" }] }));
    expect(toast.success).toHaveBeenCalledWith("1 repository imported.");
    expect(toast.error).toHaveBeenCalledWith("1 couldn't be imported. See the details below.");
    expect(await screen.findByText("The GitHub App installation can't access ada-gh/api.")).toBeInTheDocument();
    expect(refresh).toHaveBeenCalled();
  });

  it("a page from before a rebuild (Next.js UnrecognizedActionError) asks for a reload instead of spinning or crashing", async () => {
    list.mockRejectedValueOnce(new UnrecognizedActionError('Server Action "x" was not found on the server.'));
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    expect(await screen.findByText("ScanCodeFlag was updated since this page was opened. Reload the page and try again.")).toBeInTheDocument();
  });

  it("a failed request (network) ends the loading state with a retryable error, and import can't be sent twice", async () => {
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { unmount } = renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    expect(await screen.findByText("ScanCodeFlag couldn't be reached. Check your connection and try again.")).toBeInTheDocument();
    unmount();

    list.mockResolvedValue(page([repo("shop")]));
    let settle: (v: never) => void = () => {};
    importRepos.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
    const user = userEvent.setup();
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    await user.click(await screen.findByLabelText(/ada-gh\/shop/));
    const button = screen.getByRole("button", { name: "Import selected repositories (1)" });
    await user.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    await user.click(button);
    expect(importRepos).toHaveBeenCalledTimes(1);
    settle({ ok: false, error: { code: "unavailable", message: "GitHub is unavailable right now. Try again shortly." } } as never);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("GitHub is unavailable right now. Try again shortly."));
  });

  it("cancels: ends the GitHub session and imports nothing", async () => {
    list.mockResolvedValue(page([repo("shop")]));
    const user = userEvent.setup();
    renderIn(<GitHubRepositoryPicker githubLogin="ada-gh" />);
    await user.click(await screen.findByLabelText(/ada-gh\/shop/));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(endSession).toHaveBeenCalledWith({ orgId: "org1" }));
    expect(importRepos).not.toHaveBeenCalled();
  });
});
