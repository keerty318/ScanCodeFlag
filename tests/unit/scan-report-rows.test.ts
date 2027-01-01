// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CodeFinding } from "@/domain/models/code-finding";
import type { Scan } from "@/domain/models/scan";
import { CSV_BOM, runtimeEvidence, SCAN_REPORT_COLUMNS, scanReportCsv, type ScanReportInput } from "@/domain/reports/scan-report";
import type { FlagState } from "@/domain/scans/artifacts";
import { parseCsv, parseCsvRows } from "../support/csv";

/** scan-report-v4: one status row, then flags, retained items and unused-code findings, from persisted data. */

const NOW = new Date("2026-10-26T12:00:00Z");

function scan(overrides: Partial<ScanReportInput["scan"]> = {}): ScanReportInput["scan"] {
  return {
    repositoryFullName: "acme/web",
    branch: "main",
    commitSha: "abc1234",
    status: "completed",
    completedAt: NOW,
    createdAt: NOW,
    warnings: [],
    errors: [],
    coverage: { discovered: 10, eligible: 8, analyzed: 8, skipped: 2, failed: 0, byReason: {}, byLanguage: {}, byDepth: {}, listingTruncated: false, complete: true },
    codeAnalysis: null,
    aiSummary: null,
    ...overrides,
  } as ScanReportInput["scan"];
}

function finding(overrides: Partial<CodeFinding> = {}): { id: string; data: CodeFinding } {
  return {
    id: "code-1",
    data: {
      kind: "unused_declaration",
      symbol: "helper",
      symbolKind: "function",
      filePath: "src/a.ts",
      startLine: 3,
      endLine: 5,
      evidence: "moderate",
      confidence: 0.6123,
      actionable: false,
      proposedAction: "review_only",
      reviewOnlyReason: "exported",
      deletionRisk: "medium",
      reasons: [{ code: "R", message: "no references found" }],
      limitations: [],
      checked: [],
      related: [],
      risks: [],
      rule: "javascript.unused-export",
      status: "open",
      resolution: null,
      isUsed: null,
      referenceCount: null,
      aiSummary: null,
      usageStatus: "potentially_unused",
      isReferenced: "unknown",
      ...overrides,
    } as unknown as CodeFinding,
  };
}

function flag(flagKey: string, overrides: Partial<FlagState> = {}): { id: string; data: FlagState } {
  return { id: flagKey, data: { flagKey, references: [], declarations: [], usage: null, result: null, aiAnalysis: null, ...overrides } as unknown as FlagState };
}

const csvOf = (input: Partial<ScanReportInput>) =>
  scanReportCsv({ organizationId: "org1", scanId: "scan-1", scan: scan(), flagStates: [], codeFindings: [], ...input });

describe("empty and partially completed scans", () => {
  it("still states what happened when a completed scan found nothing", () => {
    const { csv, rows } = csvOf({});
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(parseCsvRows(csv)[0]).toEqual([...SCAN_REPORT_COLUMNS]);
    expect(rows).toBe(1);
    const [status] = parseCsv(csv);
    expect(status).toMatchObject({ scanId: "scan-1", repositoryName: "acme/web", branch: "main", symbolType: "scan", symbolName: "completed", filePath: "", lineNumber: "", isUsed: "" });
    expect(status!.evidence).toContain("scan completed at 2026-10-26T12:00:00.000Z on commit abc1234");
    expect(status!.evidence).toContain("coverage: 8 of 10 file(s) analysed, 2 skipped, 0 failed");
    expect(status!.evidence).toContain("nothing to report");
    expect(status!.aiSummary).toBe("AI summary unavailable (none was generated for this scan).");
  });

  it("says a partial scan is partial, why, and what the AI summary said", () => {
    const { csv } = csvOf({
      scan: scan({
        status: "partially_completed",
        coverage: { discovered: 10, eligible: 10, analyzed: 7, skipped: 0, failed: 3, byReason: {}, byLanguage: {}, byDepth: {}, listingTruncated: false, complete: false },
        warnings: [{ code: "PARTIAL_COVERAGE", message: "Partial scan: 7 of 10 eligible file(s) analyzed, 3 failed.", stage: "generating_findings", at: NOW }],
        aiSummary: { status: "failed", reason: "AI summary unavailable: The AI provider account has no remaining quota (insufficient_quota)." } as Scan["aiSummary"],
      }),
      codeFindings: [finding()],
    });
    const [status] = parseCsv(csv);
    expect(status).toMatchObject({ symbolType: "scan", symbolName: "partially_completed" });
    expect(status!.evidence).toContain("(incomplete: results cover only what was analysed)");
    expect(status!.evidence).toContain("warning PARTIAL_COVERAGE: Partial scan: 7 of 10");
    expect(status!.aiSummary).toContain("insufficient_quota");
  });
});

describe("true, false and unknown are kept apart", () => {
  it("writes false only with strong evidence, unknown otherwise, and distinguishes 0 from not counted", () => {
    const { csv } = csvOf({
      codeFindings: [
        finding({ symbol: "proven", isUsed: false, referenceCount: 0, evidence: "strong", actionable: true, proposedAction: "remove_declaration", usageStatus: "confirmed_unused", confidence: 0.9 } as Partial<CodeFinding>),
        finding({ symbol: "unsure", isUsed: null, referenceCount: null, startLine: 9 }),
      ],
    });
    const rows = parseCsv(csv);
    expect(rows.find((r) => r.symbolName === "proven")).toMatchObject({ isUsed: "false", referenceCount: "0", confidence: "0.9", recommendedAction: "propose_deletion", reviewStatus: "open", removalStatus: "eligible_for_removal" });
    expect(rows.find((r) => r.symbolName === "unsure")).toMatchObject({ isUsed: "unknown", referenceCount: "", confidence: "0.61", recommendedAction: "investigate", removalStatus: "requires_review" });
  });

  it("never reports a flag with no references as unused, and lists its references and review status", () => {
    const { csv } = csvOf({
      flagStates: [
        flag("silent"),
        flag("checkout", {
          references: [
            { sourceFile: "src/a.ts", lineNumber: 4 },
            { sourceFile: "src/b.ts", lineNumber: 9 },
          ] as FlagState["references"],
        }),
      ],
      flagReviews: new Map([["checkout", "reviewed"]]),
    });
    const rows = parseCsv(csv);
    expect(rows.find((r) => r.symbolName === "silent")).toMatchObject({ symbolType: "feature_flag", isUsed: "unknown", usageStatus: "potentially_unused", referenceCount: "0", confidence: "", reviewStatus: "no_finding" });
    expect(rows.find((r) => r.symbolName === "silent")!.evidence).toContain("no usage logs matched (not evidence of zero usage)");
    expect(rows.find((r) => r.symbolName === "checkout")).toMatchObject({ isUsed: "true", usageStatus: "referenced", referenceCount: "2", referencedBy: "src/a.ts:4; src/b.ts:9", filePath: "src/a.ts", lineNumber: "4", reviewStatus: "reviewed" });
  });

  it("lists only weak references (that don't count as uses) for an unused item", () => {
    const { csv } = csvOf({
      codeFindings: [
        finding({
          related: [
            { path: "src/index.ts", line: 2, note: "imports it but never uses it" },
            { path: "src/dup.ts", line: 1, note: "identical to helper" },
          ],
        } as Partial<CodeFinding>),
      ],
    });
    expect(parseCsv(csv).find((r) => r.symbolName === "helper")!.referencedBy).toBe("src/index.ts:2 (imports it but never uses it)");
  });
});

describe("enabled=false is never proof of non-use", () => {
  it("counts disabled evaluations as use and says so", () => {
    const usage = { windowDays: 30, aggregates: [{ environment: "production", evaluations: 500, enabledEvaluations: 0, lastSeenAt: NOW }] } as FlagState["usage"];
    expect(runtimeEvidence(usage)).toEqual({
      evaluations: 500,
      text: "runtime: 500 evaluation(s) over 30 day(s): production 500 (0% enabled); always disabled at runtime: the flag is still evaluated, so this is not evidence that it or its code is unused",
    });
    const row = parseCsv(csvOf({ flagStates: [flag("dark.launch", { usage })] }).csv).find((r) => r.symbolName === "dark.launch")!;
    expect(row).toMatchObject({ isUsed: "true", usageStatus: "evaluated_at_runtime" });
  });

  it("treats usage windows without evaluations as no evidence either way", () => {
    expect(runtimeEvidence({ windowDays: 14, aggregates: [] } as unknown as FlagState["usage"]).text).toBe("usage logs cover 14 day(s) with no evaluations of this key (not proof that it or its code is unused)");
  });
});

describe("escaping", () => {
  it("round-trips commas, quotes, line breaks and Unicode, and neutralises formulas", () => {
    const tricky = 'Calls "format", then\r\nreturns ¥ — 日本語 ✓ 🚀';
    const { csv } = csvOf({
      codeFindings: [
        finding({ symbol: "a,b", reasons: [{ code: "R", message: tricky }], filePath: "src/ünïcødé, \"quoted\".ts" } as Partial<CodeFinding>),
        finding({ symbol: "=HYPERLINK(\"http://evil\")", startLine: 20 }),
      ],
    });
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(3);
    const a = rows.find((r) => r.symbolName === "a,b")!;
    expect(a.filePath).toBe('src/ünïcødé, "quoted".ts');
    expect(a.evidence).toContain(tricky);
    // Every record has exactly the header's number of fields.
    expect(parseCsvRows(csv).every((r) => r.length === SCAN_REPORT_COLUMNS.length)).toBe(true);
    expect(rows.find((r) => r.lineNumber === "20")!.symbolName).toBe("'=HYPERLINK(\"http://evil\")");
    // UTF-8 with a BOM: the bytes decode back to the same text.
    const bytes = new TextEncoder().encode(csv);
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe(csv);
  });
});
