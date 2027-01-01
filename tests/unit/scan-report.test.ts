// @vitest-environment node
import { describe, expect, it } from "vitest";
import { aiSummaryText, codeContextFor, toCodeAiSummary, WITHHELD_SNIPPET } from "@/domain/ai/code-explanations";
import { cleanupStatusOf } from "@/domain/cleanup/status";
import type { CodeFinding } from "@/domain/models/code-finding";
import { confidenceLevel, CSV_BOM, csvCell, itemTypeFor, rowsToCsv, scanReportFileName, usageOf } from "@/domain/reports/scan-report";

const meta = { provider: "fake", model: "m", promptVersion: "v", attempts: 1, latencyMs: 1, inputTokens: null, outputTokens: null, analyzedAt: new Date(0) };

describe("CSV cells", () => {
  it("quotes separators, quotes and newlines", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
    expect(csvCell(null)).toBe("");
    expect(csvCell(0.5)).toBe("0.5");
  });

  it("neutralises spreadsheet formulas from repository-controlled text", () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe("\"'=HYPERLINK(\"\"http://evil\"\")\"");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@sum")).toBe("'@sum");
  });

  it("starts with a UTF-8 BOM and a header, even when the scan found nothing", () => {
    const csv = rowsToCsv([]);
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(csv.slice(1).split("\r\n").filter(Boolean)).toEqual(["scanId,repositoryName,branch,filePath,lineNumber,symbolName,symbolType,isUsed,usageStatus,referenceCount,referencedBy,confidence,deletionRisk,evidence,aiSummary,recommendedAction,reviewStatus,removalStatus"]);
    expect(scanReportFileName("acme/web app", "scan-123")).toBe("scancodeflag-acme-web-app-scan-123.csv");
  });
});

describe("safe usage statuses", () => {
  it("never claims more than the static evidence shows", () => {
    expect(usageOf({ kind: "unused_declaration", evidence: "strong" })).toEqual({ isReferenced: "false", usageStatus: "potentially_unused" });
    expect(usageOf({ kind: "unused_file", evidence: "weak" })).toEqual({ isReferenced: "unknown", usageStatus: "unable_to_determine" });
    expect(usageOf({ kind: "unreachable_code", evidence: "strong" })).toEqual({ isReferenced: "false", usageStatus: "potentially_unreachable" });
    expect(usageOf({ kind: "duplicate_definition", evidence: "moderate" })).toEqual({ isReferenced: "unknown", usageStatus: "unable_to_determine" });
    expect(confidenceLevel(0.92)).toBe("high");
    expect(confidenceLevel(0.6)).toBe("medium");
    expect(confidenceLevel(0.35)).toBe("low");
  });

  it("names the item type", () => {
    expect(itemTypeFor({ kind: "unused_import", symbolKind: null })).toBe("import");
    expect(itemTypeFor({ kind: "unused_declaration", symbolKind: "function" })).toBe("function");
    expect(itemTypeFor({ kind: "unused_declaration", symbolKind: "variable" })).toBe("variable");
    expect(itemTypeFor({ kind: "unused_file", symbolKind: null })).toBe("file");
    expect(itemTypeFor({ kind: "unreachable_code", symbolKind: null })).toBe("code_block");
  });
});

describe("AI summaries are advisory", () => {
  const finding = { kind: "unused_declaration", symbol: "x", symbolKind: "function", filePath: "a.ts", startLine: 1, endLine: 3, evidence: "moderate", confidence: 0.6, actionable: false, reviewOnlyReason: "impure", deletionRisk: "high", reasons: [{ code: "R", message: "no refs" }], checked: ["c"], related: [], risks: [], snippet: "const x = Date.now();" } as unknown as CodeFinding;

  it("can't recommend deleting a review-only item, and records failures plainly", () => {
    const ok = toCodeAiSummary({ status: "succeeded", response: { summary: "s", whatItDoes: "w", whySuspected: "y", checked: [], risks: [], additionalChecks: [], recommendation: "propose_deletion" }, metadata: meta }, finding, new Date(0));
    expect(ok.recommendation).toBe("investigate");
    const failed = toCodeAiSummary({ status: "failed", error: { kind: "timeout", message: "slow" }, metadata: meta }, finding, new Date(0));
    expect(failed).toMatchObject({ status: "failed", summary: null, recommendation: null, error: "slow" });
    expect(aiSummaryText(failed)).toBe("AI summary unavailable (failed: slow).");
    expect(aiSummaryText(null, "disabled")).toBe("AI summary unavailable (AI is turned off for this organization).");
    expect(aiSummaryText(null, "unavailable")).toBe("AI summary unavailable (no AI provider is configured).");
  });

  it("sends the evidence and the review-only flag, and withholds code when asked", () => {
    expect(codeContextFor(finding, { redactCode: false })).toMatchObject({ reviewOnly: true, checked: ["c"], snippet: "const x = Date.now();", lines: "1-3" });
    expect(codeContextFor(finding, { redactCode: true }).snippet).toBe(WITHHELD_SNIPPET);
  });
});

describe("cleanup status", () => {
  it("is derived from the proposal and what GitHub reported, never ahead of it", () => {
    expect(cleanupStatusOf({ status: "ready" }, null)).toBe("proposed");
    expect(cleanupStatusOf({ status: "blocked" }, null)).toBe("blocked");
    expect(cleanupStatusOf({ status: "approved" }, null)).toBe("accepted");
    expect(cleanupStatusOf({ status: "approved" }, { status: "creating" })).toBe("accepted");
    expect(cleanupStatusOf({ status: "approved" }, { status: "open" })).toBe("pr_open");
    expect(cleanupStatusOf({ status: "approved" }, { status: "failed" })).toBe("failed");
    expect(cleanupStatusOf({ status: "approved" }, { status: "merged" })).toBe("merged");
    expect(cleanupStatusOf({ status: "rejected" }, { status: "closed", decision: "declined" })).toBe("rejected");
    expect(cleanupStatusOf({ status: "stale" }, { status: "failed" })).toBe("stale");
    expect(cleanupStatusOf({ status: "rejected" }, null)).toBe("rejected");
  });
});

describe("REPORT_FAILED warning", () => {
  it("explains a missing Storage bucket as setup, and keeps other errors' messages", async () => {
    const { reportFailureMessage } = await import("@/domain/scans/stages");
    const { isMissingBucketError } = await import("@/domain/data/file-store");
    const missing = Object.assign(new Error("The specified bucket does not exist."), { code: 404 });
    expect(isMissingBucketError(missing)).toBe(true);
    expect(reportFailureMessage(missing)).toMatch(/^The CSV report couldn't be cached: REPORT_STORAGE=firebase is set, but the Cloud Storage bucket .* doesn't exist\. Set REPORT_STORAGE=none .* generated on download instead\.$/);
    expect(isMissingBucketError(new Error("socket hang up"))).toBe(false);
    expect(reportFailureMessage(new Error("socket hang up"))).toBe("The CSV report couldn't be stored (socket hang up); it is generated on download instead.");
  });
});
