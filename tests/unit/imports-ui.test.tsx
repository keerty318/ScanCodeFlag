import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorsCsv, ImportErrorsDialog } from "@/components/imports/import-errors-dialog";
import { ImportsTable } from "@/components/imports/imports-table";
import { UploadCard } from "@/components/imports/upload-card";
import { WorkspaceProvider } from "@/components/providers/workspace-provider";

const actions = vi.hoisted(() => ({
  importUsageFileAction: vi.fn(),
}));
vi.mock("@/app/(app)/imports/actions", () => actions);
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const NOW = new Date("2026-03-10T12:00:00Z");

beforeEach(() => vi.clearAllMocks());

describe("ImportsTable", () => {
  it("shows file, status, rows, valid, invalid, errors and created time", () => {
    render(
      <ImportsTable
        now={NOW}
        rows={[
          {
            id: "1",
            fileName: "usage.csv",
            format: "csv",
            status: "completed",
            totalRows: 1200,
            validRows: 1190,
            invalidRows: 10,
            errorCount: 12,
            errors: [{ row: 5, field: "flagKey", message: "bad" }],
            error: null,
            createdAt: "2026-03-10T10:00:00Z",
          },
          {
            id: "2",
            fileName: "Demo dataset",
            format: "demo",
            status: "processing",
            totalRows: null,
            validRows: null,
            invalidRows: null,
            errorCount: 0,
            errors: [],
            error: null,
            createdAt: "2026-03-10T11:59:00Z",
          },
          {
            id: "3",
            fileName: "broken.json",
            format: "json",
            status: "failed",
            totalRows: null,
            validRows: null,
            invalidRows: null,
            errorCount: 0,
            errors: [],
            error: { code: "malformed_json", message: "Not JSON" },
            createdAt: "2026-03-09T12:00:00Z",
          },
        ]}
      />,
    );
    const [, done, processing, failed] = screen.getAllByRole("row");
    expect(within(done!).getByText("usage.csv")).toBeInTheDocument();
    expect(within(done!).getByText("Completed")).toBeInTheDocument();
    for (const n of ["1,200", "1,190", "10"])
      expect(within(done!).getByText(n)).toBeInTheDocument();
    expect(within(done!).getByRole("button", { name: "View 12 errors" })).toBeInTheDocument();
    expect(within(done!).getByText("2 hours ago")).toBeInTheDocument();
    expect(within(processing!).getByText("Processing")).toBeInTheDocument();
    expect(within(processing!).getByText("demo")).toBeInTheDocument();
    expect(within(failed!).getByText("Failed")).toBeInTheDocument();
    expect(within(failed!).getByRole("button", { name: "View error" })).toBeInTheDocument();
  });
});

describe("ImportErrorsDialog", () => {
  it("lists row errors with row numbers and notes truncation", async () => {
    render(
      <ImportErrorsDialog
        fileName="usage.csv"
        errorCount={250}
        fileError={null}
        errors={[{ row: 7, field: "timestamp", message: "Timestamp is in the future." }]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "View 250 errors" }));
    const row = screen.getByRole("cell", { name: "7" }).closest("tr")!;
    expect(within(row).getByText("timestamp")).toBeInTheDocument();
    expect(within(row).getByText("Timestamp is in the future.")).toBeInTheDocument();
    expect(screen.getByText(/first 1 of 250 errors/)).toBeInTheDocument();
  });

  it("exports errors as formula-safe CSV", () => {
    expect(errorsCsv([{ row: 2, field: null, message: "=cmd|' /C calc'!A0" }])).toBe(
      "row,field,message\r\n2,,'=cmd|' /C calc'!A0\r\n",
    );
  });
});

describe("UploadCard", () => {
  const renderCard = () =>
    render(
      <WorkspaceProvider
        value={{
          user: { uid: "u", email: null, displayName: null, photoURL: null },
          organization: { id: "orgA", name: "Acme", role: "maintainer" },
          organizations: [],
        }}
      >
        <UploadCard />
      </WorkspaceProvider>,
    );

  it("sends the file straight to the server (no file storage), shows progress, then the result", async () => {
    let finish: (value: unknown) => void = () => undefined;
    actions.importUsageFileAction.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    renderCard();
    const file = new File(["flagKey,timestamp,environment,enabled\na,2026-03-01,prod,true\n"], "usage.csv", { type: "text/csv" });
    await userEvent.upload(screen.getByLabelText("Usage log file"), file);

    expect(actions.importUsageFileAction).toHaveBeenCalledTimes(1);
    const form = actions.importUsageFileAction.mock.calls[0]![0] as FormData;
    expect(form.get("orgId")).toBe("orgA");
    expect((form.get("file") as File).name).toBe("usage.csv");
    expect(await screen.findByText(/Uploading and processing usage.csv/)).toBeInTheDocument();
    // Busy: a second file can't be sent meanwhile.
    expect(screen.getByLabelText("Usage log file")).toBeDisabled();

    finish({ ok: true, data: { importId: "imp1", status: "completed", totalRows: 3, validRows: 2, invalidRows: 1, errorCount: 1 } });
    expect(await screen.findByText("usage.csv: 2 valid, 1 invalid rows.")).toBeInTheDocument();
  });

  it("rejects unsupported or oversized files before contacting the server", async () => {
    renderCard();
    await userEvent.upload(screen.getByLabelText("Usage log file"), new File(["MZ"], "tool.exe", { type: "application/octet-stream" }), { applyAccept: false });
    expect(await screen.findByRole("alert")).toHaveTextContent("Only .csv and .json files are supported.");
    const big = new File(["a"], "big.csv", { type: "text/csv" });
    Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
    await userEvent.upload(screen.getByLabelText("Usage log file"), big);
    expect(await screen.findByRole("alert")).toHaveTextContent("Files must be 10 MB or smaller.");
    expect(actions.importUsageFileAction).not.toHaveBeenCalled();
  });

  it("shows server-side rejections and failed requests", async () => {
    actions.importUsageFileAction.mockResolvedValueOnce({ ok: false, error: { code: "permission-denied", message: "Your role does not allow this action." } });
    renderCard();
    await userEvent.upload(screen.getByLabelText("Usage log file"), new File(["a"], "u.json", { type: "application/json" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your role does not allow this action.");

    actions.importUsageFileAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await userEvent.upload(screen.getByLabelText("Usage log file"), new File(["a"], "u.json", { type: "application/json" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("ScanCodeFlag couldn't be reached.");
  });
});
