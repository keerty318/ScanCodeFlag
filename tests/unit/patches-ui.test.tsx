import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvePatchAction,
  generatePatchAction,
  rejectPatchAction,
} from "@/app/(app)/findings/actions";
import { DiffViewer } from "@/components/patches/diff-viewer";
import { PatchPanel } from "@/components/patches/patch-panel";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { DiffService } from "@/domain/patches/diff";
import type { Role } from "@/domain/rbac/roles";
import type { PatchView } from "@/lib/patches/view";

vi.mock("@/app/(app)/findings/actions", () => ({
  generatePatchAction: vi.fn(),
  approvePatchAction: vi.fn(),
  rejectPatchAction: vi.fn(),
  findingActionAction: vi.fn(),
  overrideClassificationAction: vi.fn(),
  addFindingCommentAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);

const diff = new DiffService().fileDiff(
  "src/checkout.ts",
  [
    "function f() {",
    '  if (isEnabled("new_checkout")) {',
    "    newCheckout();",
    "  } else {",
    "    oldCheckout();",
    "  }",
    "}",
    "",
  ].join("\n"),
  ["function f() {", "  newCheckout();", "}", ""].join("\n"),
).text;

const patch: PatchView = {
  id: "p1",
  flagKey: "new_checkout",
  status: "ready",
  keptValue: true,
  blockers: [],
  warnings: [],
  baseCommitSha: null,
  candidateFiles: ["src/checkout.ts", "src/alias.ts"],
  approvedFiles: ["src/checkout.ts"],
  files: [
    {
      path: "src/checkout.ts",
      language: "typescript",
      status: "changed",
      issues: [],
      transformations: [
        {
          rule: "if-statement",
          line: 2,
          description: "Kept the then branch and removed the flag check.",
        },
      ],
      removedImports: ["isEnabled"],
      additions: 1,
      deletions: 5,
      originalSha256: "a".repeat(64),
      updatedSha256: "b".repeat(64),
    },
  ],
  summary: { filesChanged: 1, filesSkipped: 0, additions: 1, deletions: 5, transformations: 1 },
  validation: {
    passed: true,
    skipped: [],
    checks: [
      {
        code: "SYNTAX_VALID",
        path: "src/checkout.ts",
        passed: true,
        message: "The changed file parses without syntax errors.",
      },
    ],
  },
  diff,
  diffTruncated: false,
  engineVersion: "patch-engine-v1",
  generatedBy: "u2",
  approvedBy: null,
  approvedAt: null,
  rejectedBy: null,
  rejectionReason: null,
  createdAt: "2026-08-01T12:00:00.000Z",
  current: true,
};

beforeEach(() => {
  vi.mocked(generatePatchAction)
    .mockReset()
    .mockResolvedValue({ ok: true, data: { patchId: "p2", status: "ready" } });
  vi.mocked(approvePatchAction).mockReset().mockResolvedValue({ ok: true, data: null });
  vi.mocked(rejectPatchAction).mockReset().mockResolvedValue({ ok: true, data: null });
});

describe("DiffViewer", () => {
  it("renders files, hunks, line numbers and accessible change markers", () => {
    render(<DiffViewer diff={diff} />);
    expect(screen.getByText("src/checkout.ts")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("−5")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Changes to src/checkout.ts" });
    expect(within(table).getAllByText("Removed:")).toHaveLength(5);
    expect(within(table).getAllByText("Added:")).toHaveLength(1);
    expect(table).toHaveTextContent('if (isEnabled("new_checkout")) {');
  });

  it("handles empty and truncated diffs", () => {
    const { rerender } = render(<DiffViewer diff="" />);
    expect(screen.getByText("No changes.")).toBeInTheDocument();
    rerender(<DiffViewer diff={diff} truncated />);
    expect(screen.getByText(/too large to show in full/)).toBeInTheDocument();
  });
});

describe("PatchPanel", () => {
  it("offers patch generation for the selected files when there is no patch", async () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={["src/a.ts", "src/b.ts"]}
        patch={null}
        findingApproved={false}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /generate cleanup patch/i }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/nothing in the repository changes/i)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "src/b.ts" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Generate patch" }));
    expect(generatePatchAction).toHaveBeenCalledWith({
      orgId: "org1",
      findingId: "f1",
      files: ["src/a.ts"],
    });
  });

  it("disables generation with no files selected", async () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={["src/a.ts"]}
        patch={null}
        findingApproved={false}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /generate cleanup patch/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: "src/a.ts" }));
    expect(screen.getByRole("button", { name: "Generate patch" })).toBeDisabled();
  });

  it("shows the diff, validation and transformations, read-only for viewers", () => {
    withRole(
      "viewer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        patch={patch}
        findingApproved
      />,
    );
    expect(screen.getByText("Ready for approval")).toBeInTheDocument();
    expect(screen.getByText(/all 1 checks passed/)).toBeInTheDocument();
    expect(screen.getByText(/Removed unused imports: isEnabled/)).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Changes to src/checkout.ts" })).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("requires ticking 'I reviewed every change' before approving", async () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        patch={patch}
        findingApproved
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /approve patch/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByText(/does not change the repository or open a pull request/),
    ).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Approve patch" });
    expect(confirm).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: /I reviewed every change/ }),
    );
    await userEvent.click(confirm);
    expect(approvePatchAction).toHaveBeenCalledWith({
      orgId: "org1",
      patchId: "p1",
      reviewedDiff: true,
      note: undefined,
    });
  });

  it("blocks approval until the cleanup is approved and the patch is current", () => {
    const { unmount } = withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        patch={patch}
        findingApproved={false}
      />,
    );
    expect(screen.getByRole("button", { name: /approve patch/i })).toBeDisabled();
    expect(screen.getByText(/Approve the cleanup for this finding/)).toBeInTheDocument();
    unmount();
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        patch={{ ...patch, current: false }}
        findingApproved
      />,
    );
    expect(screen.getByRole("button", { name: /approve patch/i })).toBeDisabled();
    expect(screen.getByText(/re-analysed after this patch was generated/)).toBeInTheDocument();
  });

  it("rejects with a required reason", async () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        patch={patch}
        findingApproved
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /reject patch/i }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Reject patch" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Reason"), "Not yet");
    await userEvent.click(confirm);
    expect(rejectPatchAction).toHaveBeenCalledWith({
      orgId: "org1",
      patchId: "p1",
      reason: "Not yet",
    });
  });

  it("explains blocked patches and skipped files", () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        findingApproved
        patch={{
          ...patch,
          status: "needs_review",
          blockers: [],
          files: [
            ...patch.files,
            {
              ...patch.files[0]!,
              path: "src/alias.ts",
              status: "skipped",
              issues: [
                {
                  code: "UNSUPPORTED_REFERENCE",
                  message: "This reference isn't a supported flag check.",
                  line: 1,
                },
              ],
              transformations: [],
              removedImports: [],
            },
          ],
        }}
      />,
    );
    expect(
      screen.getByText(/Needs manual review: 1 file\(s\) were left unchanged/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/This reference isn't a supported flag check\. \(line 1\)/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve patch/i })).not.toBeInTheDocument();
  });

  it("lists blockers when no patch could be generated", () => {
    withRole(
      "maintainer",
      <PatchPanel
        findingId="f1"
        candidateFiles={patch.candidateFiles}
        findingApproved
        patch={{
          ...patch,
          status: "blocked",
          diff: "",
          files: [],
          validation: { passed: false, checks: [], skipped: [] },
          blockers: [{ code: "LOW_CONFIDENCE", message: "Analysis confidence is 60%." }],
        }}
      />,
    );
    expect(screen.getByText("No patch was generated")).toBeInTheDocument();
    expect(screen.getByText("Analysis confidence is 60%.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /regenerate patch/i })).toBeInTheDocument();
  });
});

describe("server-only boundaries", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it("keeps the patch engine, services and artifacts out of client components", () => {
    const offenders = ["app", "components", "hooks", "lib"].flatMap(files).filter((f) => {
      const src = readFileSync(f, "utf8");
      return (
        /^["']use client["']/.test(src) &&
        /@\/domain\/services|@\/domain\/patches\/(generator|validation|typescript-ast|imports)|node:crypto|typescript"/.test(
          src,
        )
      );
    });
    expect(offenders).toEqual([]);
  });
});
