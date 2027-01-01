import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelScanAction, retryScanAction } from "@/app/(app)/scans/actions";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { ScanActions } from "@/components/scans/scan-actions";
import { StartScanDialog } from "@/components/scans/start-scan-dialog";
import { ScanDetailView } from "@/components/scans/scan-detail";
import { LiveScansList, ScansTable } from "@/components/scans/scans-list";
import type { Role } from "@/domain/rbac/roles";
import type { ScanView } from "@/lib/scans/view";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));
vi.mock("@/app/(app)/scans/actions", () => ({
  startScanAction: vi.fn(),
  cancelScanAction: vi.fn(),
  retryScanAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The live listener returns every scan in the organization (real and demo).
const live = vi.hoisted(() => ({ scans: [] as unknown[] }));
vi.mock("@/hooks/use-live-scans", () => ({ useLiveScans: () => ({ scans: live.scans, error: null }) }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);

const base: ScanView = {
  id: "scan-1",
  repositoryId: "repo1",
  repositoryFullName: "acme/web",
  branch: "main",
  commitSha: null,
  sdkDependencies: [],
  trigger: "manual",
  requestedBy: "u1",
  correlationId: "scn_abcdef0123456789abcdef01",
  currentStage: "detecting_flags",
  status: "running",
  progress: 34,
  totalFiles: 120,
  filesScanned: 50,
  flagsDetected: 7,
  findingsGenerated: 0,
  warnings: [
    {
      code: "DYNAMIC_REFERENCES",
      message: "2 dynamic flag references could not be resolved.",
      stage: "detecting_flags",
      at: "2026-05-01T10:00:02.000Z",
    },
  ],
  errors: [],
  degradedStages: [],
  startedAt: "2026-05-01T10:00:00.000Z",
  completedAt: null,
  durationMs: null,
  createdAt: "2026-05-01T09:59:59.000Z",
  attempt: 0,
  maxAttempts: 3,
  retryOf: null,
  retriedBy: null,
  cancelRequested: false,
};

beforeEach(() => {
  vi.mocked(cancelScanAction).mockReset();
  vi.mocked(retryScanAction).mockReset();
  push.mockReset();
});

describe("ScansTable", () => {
  it("lists scans with stage, files, flags and findings", () => {
    render(<ScansTable scans={[base]} now={new Date("2026-05-01T10:05:00Z")} />);
    const [, row] = screen.getAllByRole("row");
    expect(within(row!).getByRole("link", { name: "acme/web" })).toHaveAttribute(
      "href",
      "/scans/scan-1",
    );
    expect(within(row!).getByText("Detecting flags")).toBeInTheDocument();
    expect(within(row!).getByText("50 / 120")).toBeInTheDocument();
    expect(within(row!).getByText("7")).toBeInTheDocument();
    expect(within(row!).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "34");
  });

  it("shows an empty state", () => {
    render(<ScansTable scans={[]} />);
    expect(screen.getByText("No scans yet")).toBeInTheDocument();
  });
});

describe("ScanDetailView", () => {
  it("shows progress, current stage, counters, times, warnings and errors", () => {
    withRole("viewer", <ScanDetailView scan={base} />);
    expect(screen.getByRole("progressbar", { name: "Scan progress" })).toHaveAttribute(
      "aria-valuenow",
      "34",
    );
    expect(screen.getByText("Current stage: Detecting flags")).toBeInTheDocument();
    expect(
      screen.getByRole("list", { name: "Scan stages" }).querySelector("[aria-current=step]"),
    ).toHaveTextContent("Detecting flags");
    expect(screen.getByText("50 / 120")).toBeInTheDocument();
    expect(screen.getByText("Flags detected").parentElement).toHaveTextContent("Flags detected7");
    expect(screen.getByText("Findings").parentElement).toHaveTextContent("Findings0");
    expect(screen.getByText("Started")).toBeInTheDocument();
    expect(screen.getByText("Completed").nextElementSibling).toHaveTextContent("—");
    expect(screen.getByText("DYNAMIC_REFERENCES")).toBeInTheDocument();
    expect(screen.getByText(base.correlationId)).toBeInTheDocument();
  });

  it("explains partial completion", () => {
    withRole(
      "viewer",
      <ScanDetailView
        scan={{
          ...base,
          status: "partially_completed",
          currentStage: "partially_completed",
          progress: 100,
          degradedStages: ["ai_enrichment"],
        }}
      />,
    );
    expect(screen.getByText(/ai enrichment had problems/i)).toBeInTheDocument();
  });
});

describe("ScanActions", () => {
  it("hides cancel and retry from viewers", () => {
    withRole("viewer", <ScanActions scan={base} />);
    expect(screen.queryByRole("button", { name: /cancel scan/i })).not.toBeInTheDocument();
    withRole(
      "viewer",
      <ScanActions scan={{ ...base, status: "failed", currentStage: "failed" }} />,
    );
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("requires confirmation before cancelling", async () => {
    vi.mocked(cancelScanAction).mockResolvedValue({ ok: true, data: { state: "cancelling" } });
    withRole("maintainer", <ScanActions scan={base} />);
    await userEvent.click(screen.getByRole("button", { name: /cancel scan/i }));
    expect(cancelScanAction).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel scan" }));
    expect(cancelScanAction).toHaveBeenCalledWith({ orgId: "org1", scanId: "scan-1" });
  });

  it("confirms a retry and navigates to the new scan", async () => {
    vi.mocked(retryScanAction).mockResolvedValue({
      ok: true,
      data: { scanId: "scan-2", created: true },
    });
    withRole(
      "maintainer",
      <ScanActions scan={{ ...base, status: "failed", currentStage: "failed" }} />,
    );
    expect(screen.queryByRole("button", { name: /cancel scan/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /retry scan/i }));
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Retry scan" }),
    );
    expect(retryScanAction).toHaveBeenCalledWith({ orgId: "org1", scanId: "scan-1" });
    expect(push).toHaveBeenCalledWith("/scans/scan-2");
  });

  it("links to the existing retry instead of offering another", () => {
    withRole(
      "admin",
      <ScanActions
        scan={{ ...base, status: "failed", currentStage: "failed", retriedBy: "scan-2" }}
      />,
    );
    expect(screen.getByRole("link", { name: "View retry" })).toHaveAttribute(
      "href",
      "/scans/scan-2",
    );
    expect(screen.queryByRole("button", { name: /retry scan/i })).not.toBeInTheDocument();
  });

  it("offers nothing destructive on a completed scan", () => {
    withRole(
      "admin",
      <ScanActions
        scan={{ ...base, status: "completed", currentStage: "completed", progress: 100 }}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("ScanDetailView commit and SDKs", () => {
  it("shows the scanned commit and the flag SDKs found in manifests", () => {
    withRole(
      "viewer",
      <ScanDetailView
        scan={{
          ...base,
          commitSha: "0123456789abcdef0123456789abcdef01234567",
          sdkDependencies: [{ provider: "unleash", packageName: "unleash-client", version: "^5.0.0", manifest: "package.json" }],
        }}
      />,
    );
    expect(screen.getByText(/commit 0123456/)).toBeInTheDocument();
    expect(screen.getByText(/Flag SDKs in dependencies: unleash-client \^5.0.0 \(package.json\)/)).toBeInTheDocument();
  });

  it("says when the commit hasn't been resolved", () => {
    withRole("viewer", <ScanDetailView scan={base} />);
    expect(screen.getByText(/commit not resolved/)).toBeInTheDocument();
  });
});

describe("LiveScansList", () => {
  const real = { ...base, id: "scan-real", repositoryId: "repo1", repositoryFullName: "acme/web" };
  const legacy = { ...base, id: "scan-legacy", repositoryId: "legacy-demo", repositoryFullName: "demo/acme-storefront" };
  beforeEach(() => {
    live.scans = [real, legacy];
  });

  it("never lists scans of hidden (legacy demo) repositories, including live updates", () => {
    withRole("viewer", <LiveScansList initial={[real]} hiddenRepositoryIds={["legacy-demo"]} />);
    expect(screen.getByText("acme/web")).toBeInTheDocument();
    expect(screen.queryByText("demo/acme-storefront")).not.toBeInTheDocument();
    expect(screen.queryByText("Demo", { exact: true })).not.toBeInTheDocument();
  });

  it("shows the empty state when there are no scans", () => {
    live.scans = [];
    withRole("viewer", <LiveScansList initial={[]} />);
    expect(screen.getByText("No scans yet")).toBeInTheDocument();
  });
});

describe("StartScanDialog on a repository page", () => {
  it("is labelled 'Scan repository' and offers the default and tracked branches", async () => {
    withRole(
      "maintainer",
      <StartScanDialog
        triggerLabel="Scan repository"
        repositories={[{ id: "repo1", fullName: "acme/web", defaultBranch: "main", trackedBranches: ["release"] }]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /scan repository/i }));
    expect(screen.getByRole("dialog")).toHaveTextContent("acme/web");
    expect(screen.getByRole("dialog")).toHaveTextContent("main");
  });
});
