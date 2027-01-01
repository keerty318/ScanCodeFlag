import { aiSummaryText } from "@/domain/ai/code-explanations";
import type { ReferencedItem } from "@/domain/code-analysis/cross-file";
import { usageStatusFor } from "@/domain/code-analysis/status";
import type { CodeFinding } from "@/domain/models/code-finding";
import type { Scan } from "@/domain/models/scan";
import type { FlagState } from "@/domain/scans/artifacts";

/**
 * The scan report: a CSV generated from a scan's own persisted output. It lists
 * every feature flag the scan analysed, every referenced (retained) file and
 * symbol the analyzers resolved, and every unused-code finding, so retained,
 * potentially unused, review-only, proposed and committed items can be told
 * apart. Pure.
 *
 * Statuses come from static evidence only (domain/code-analysis/status.ts);
 * usage logs are context and missing logs never mean zero usage.
 * The optional runtime-usage-log import is a different file (domain/usage/template.ts).
 */

export const SCAN_REPORT_VERSION = "scan-report-v4";

/** The report's columns, in order (docs/code-cleanup.md, "Scan report"). */
export const SCAN_REPORT_COLUMNS = [
  "scanId",
  "repositoryName",
  "branch",
  "filePath",
  "lineNumber",
  "symbolName",
  "symbolType",
  "isUsed",
  "usageStatus",
  "referenceCount",
  "referencedBy",
  "confidence",
  "deletionRisk",
  "evidence",
  "aiSummary",
  "recommendedAction",
  "reviewStatus",
  "removalStatus",
] as const;

export type ReportRow = Record<(typeof SCAN_REPORT_COLUMNS)[number], string | number | null>;

/** UTF-8 byte-order mark: Excel needs it to read UTF-8 CSV correctly. */
export const CSV_BOM = "﻿";

/** Where an item stands in the cleanup workflow. */
export const REMOVAL_STATUSES = [
  "retained",
  "not_proposed",
  "requires_review",
  "eligible_for_removal",
  "proposed_for_removal",
  "accepted_pending_pr",
  "committed_in_cleanup_branch",
  "removed_merged",
  "rejected_kept",
  "no_longer_detected",
] as const;
export type RemovalStatus = (typeof REMOVAL_STATUSES)[number];

/**
 * One CSV cell. Quotes when needed, and neutralises spreadsheet formulas
 * (cells starting with = + - @ tab or CR are prefixed with ').
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  let s = typeof value === "number" ? String(value) : value;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function confidenceLevel(confidence: number): "high" | "medium" | "low" {
  return confidence >= 0.75 ? "high" : confidence >= 0.5 ? "medium" : "low";
}

const ITEM_TYPES: Record<string, string> = {
  function: "function",
  class: "function",
  default: "function",
  variable: "variable",
  enum: "variable",
  type: "type",
  interface: "type",
};

export function itemTypeFor(f: Pick<CodeFinding, "kind" | "symbolKind">): string {
  switch (f.kind) {
    case "unused_import":
      return "import";
    case "unused_file":
      return "file";
    case "unreachable_code":
      return "code_block";
    case "duplicate_definition":
      return "function";
    default:
      return ITEM_TYPES[f.symbolKind ?? ""] ?? "variable";
  }
}

/** Safe usage status (stored on findings since scan-report-v3; derived for older ones). */
export function usageOf(f: Pick<CodeFinding, "kind" | "evidence"> & Partial<Pick<CodeFinding, "usageStatus" | "isReferenced">>): { isReferenced: string; usageStatus: string } {
  if (f.usageStatus && f.isReferenced) return { isReferenced: f.isReferenced, usageStatus: f.usageStatus };
  const s = usageStatusFor({ kind: f.kind, evidence: f.evidence });
  return { isReferenced: s.isReferenced, usageStatus: s.usageStatus };
}

const RECOMMENDED: Record<CodeFinding["proposedAction"], string> = {
  remove_import: "propose_deletion",
  remove_declaration: "propose_deletion",
  delete_file: "propose_deletion",
  remove_unreachable: "propose_deletion",
  review_only: "investigate",
};

/** Removal status of a code finding from its own status and the cleanup records. */
export function removalStatusFor(
  f: Pick<CodeFinding, "status" | "resolution" | "actionable">,
  cleanup: { patchStatus: string; prStatus: string | null; committed: boolean } | null,
): RemovalStatus {
  if (f.status === "resolved") return f.resolution === "merged" ? "removed_merged" : "no_longer_detected";
  if (f.status === "rejected") return "rejected_kept";
  if (cleanup?.prStatus === "merged") return "removed_merged";
  if (cleanup && cleanup.committed && (cleanup.prStatus === "open" || cleanup.prStatus === "creating" || cleanup.prStatus === "failed")) return "committed_in_cleanup_branch";
  if (f.status === "accepted") return "accepted_pending_pr";
  if (cleanup && (cleanup.patchStatus === "ready" || cleanup.patchStatus === "needs_review")) return "proposed_for_removal";
  return f.actionable ? "eligible_for_removal" : "requires_review";
}

export interface ScanReportInput {
  organizationId: string;
  scanId: string;
  scan: Pick<Scan, "repositoryFullName" | "branch" | "commitSha" | "status" | "completedAt" | "createdAt" | "warnings" | "errors" | "coverage" | "codeAnalysis" | "aiSummary">;
  flagStates: { id: string; data: FlagState }[];
  codeFindings: { id: string; data: CodeFinding }[];
  /** Referenced (retained) files and symbols from the analyzers. */
  referenced?: readonly ReferencedItem[];
  /** Latest cleanup proposal and pull request per code finding. */
  cleanup?: ReadonlyMap<string, { patchStatus: string; prStatus: string | null; committed: boolean }>;
  /** Review status of each flag's finding (by flag key); flags without one have no finding. */
  flagReviews?: ReadonlyMap<string, string>;
}

function aiStatusFromWarnings(warnings: Scan["warnings"]): "disabled" | "unavailable" | null {
  if (warnings.some((w) => w.code === "AI_DISABLED")) return "disabled";
  if (warnings.some((w) => w.code === "AI_UNAVAILABLE")) return "unavailable";
  return null;
}

/** true / false / unknown, never a guess: false only on strong static evidence. */
const triState = (v: boolean | null | undefined): "true" | "false" | "unknown" => (v === true ? "true" : v === false ? "false" : "unknown");
/** 0..1 with two decimals; empty when not computed. */
const confidenceCell = (c: number | null | undefined) => (typeof c === "number" ? Math.round(c * 100) / 100 : null);
const MAX_LISTED = 20;
const listed = (items: readonly string[]) => (items.length > MAX_LISTED ? `${items.slice(0, MAX_LISTED).join("; ")}; … and ${items.length - MAX_LISTED} more` : items.join("; "));

/** Runtime evidence from usage rows matched to this repository (exact key). Disabled evaluations still count as use. */
export function runtimeEvidence(usage: FlagState["usage"]): { evaluations: number; text: string } {
  if (!usage || usage.windowDays === 0) return { evaluations: 0, text: "no usage logs matched (not evidence of zero usage)" };
  const total = usage.aggregates.reduce((n, a) => n + a.evaluations, 0);
  if (total === 0) return { evaluations: 0, text: `usage logs cover ${usage.windowDays} day(s) with no evaluations of this key (not proof that it or its code is unused)` };
  const enabled = usage.aggregates.reduce((n, a) => n + a.enabledEvaluations, 0);
  const envs = usage.aggregates.map((a) => `${a.environment} ${a.evaluations} (${a.evaluations ? Math.round((a.enabledEvaluations / a.evaluations) * 100) : 0}% enabled)`).join(", ");
  const always = enabled === 0 ? "; always disabled at runtime: the flag is still evaluated, so this is not evidence that it or its code is unused" : "";
  return { evaluations: total, text: `runtime: ${total} evaluation(s) over ${usage.windowDays} day(s): ${envs}${always}` };
}

/** Related locations that refer to an unused item without using it (they don't count as references). */
const WEAK_REFERENCE = /^(imports it but never uses it|loads this script|loads files matching|mentions )/;

function scanStatusRow(input: ScanReportInput, counts: { flags: number; findings: number; referenced: number }): ReportRow {
  const { scan } = input;
  const cov = scan.coverage;
  const evidence = [
    `scan ${scan.status} at ${(scan.completedAt ?? scan.createdAt).toISOString()}${scan.commitSha ? ` on commit ${scan.commitSha}` : ""}`,
    cov ? `coverage: ${cov.analyzed} of ${cov.discovered} file(s) analysed, ${cov.skipped} skipped, ${cov.failed} failed${cov.complete ? "" : " (incomplete: results cover only what was analysed)"}` : "coverage: not recorded",
    `${counts.flags} feature flag(s), ${counts.findings} unused-code finding(s), ${counts.referenced} referenced item(s)`,
    counts.flags + counts.findings + counts.referenced === 0 ? "nothing to report: the scan found no flags, unused code or referenced items" : null,
    ...scan.codeAnalysis?.limitations.slice(0, 3).map((l) => `limitation: ${l}`) ?? [],
    ...scan.warnings.slice(0, 10).map((w) => `warning ${w.code}: ${w.message}`),
    ...scan.errors.slice(0, 5).map((e) => `error ${e.code}: ${e.message}`),
  ].filter(Boolean);
  const ai = scan.aiSummary;
  return {
    scanId: input.scanId,
    repositoryName: scan.repositoryFullName,
    branch: scan.branch,
    filePath: null,
    lineNumber: null,
    symbolName: scan.status,
    symbolType: "scan",
    isUsed: null,
    usageStatus: null,
    referenceCount: null,
    referencedBy: null,
    confidence: null,
    deletionRisk: null,
    evidence: evidence.join("; "),
    aiSummary: ai?.status === "succeeded" ? [ai.overview, ai.cleanupSummary, ai.uncertainty].filter(Boolean).join(" ") : ai?.reason ?? "AI summary unavailable (none was generated for this scan).",
    recommendedAction: null,
    reviewStatus: null,
    removalStatus: null,
  };
}

/**
 * Rows from what the scan persisted: one scan status row (always, so an empty
 * or partially completed scan still says what happened), every analysed
 * feature flag, every referenced (retained) item, and every unused-code finding.
 */
export function scanReportRows(input: ScanReportInput): ReportRow[] {
  const { scan } = input;
  const aiStatus = aiStatusFromWarnings(scan.warnings);
  const common = { scanId: input.scanId, repositoryName: scan.repositoryFullName, branch: scan.branch };
  const rows: ReportRow[] = [];

  // Feature flags: every flag the scan analysed, referenced or not.
  for (const { data: s } of [...input.flagStates].sort((a, b) => a.data.flagKey.localeCompare(b.data.flagKey))) {
    const refs = s.references;
    const first = refs[0] ?? null;
    const declaration = s.declarations[0] ?? null;
    const runtime = runtimeEvidence(s.usage);
    const result = s.result;
    const ai = s.aiAnalysis;
    // Used: referenced in code, or evaluated at runtime (enabled or not). No references is never proof of non-use.
    const isUsed = refs.length > 0 || runtime.evaluations > 0 ? true : null;
    rows.push({
      ...common,
      filePath: first?.sourceFile ?? declaration?.sourceFile ?? null,
      lineNumber: first?.lineNumber ?? declaration?.lineNumber ?? null,
      symbolName: s.flagKey,
      symbolType: "feature_flag",
      isUsed: triState(isUsed),
      usageStatus: refs.length ? "referenced" : runtime.evaluations > 0 ? "evaluated_at_runtime" : "potentially_unused",
      referenceCount: refs.length,
      referencedBy: listed(refs.map((r) => `${r.sourceFile}:${r.lineNumber}`)),
      confidence: confidenceCell(result?.confidence),
      evidence: [
        refs.length ? `${refs.length} code reference(s)` : "no code references found in the scanned files (dynamic keys and other repositories can't be seen)",
        declaration ? `declared in ${declaration.sourceFile}:${declaration.lineNumber}` : null,
        runtime.text,
        result ? `classification: ${result.classification} (${result.explanation})` : null,
      ]
        .filter(Boolean)
        .join("; "),
      deletionRisk: result ? (result.riskLevel === "critical" ? "high" : result.riskLevel) : "high",
      aiSummary: ai?.status === "succeeded" ? (ai.reasoning ?? "") : ai ? `AI summary unavailable (failed: ${ai.error?.message ?? "unknown error"}).` : aiSummaryText(null, aiStatus),
      recommendedAction: result?.recommendedAction ?? "collect_more_data",
      reviewStatus: input.flagReviews?.get(s.flagKey) ?? "no_finding",
      removalStatus: refs.length ? "retained" : "not_proposed",
    });
  }

  // Retained: files and symbols the analyzers found referenced.
  for (const r of [...(input.referenced ?? [])].sort((a, b) => a.filePath.localeCompare(b.filePath) || (a.startLine ?? 0) - (b.startLine ?? 0))) {
    rows.push({
      ...common,
      filePath: r.filePath,
      lineNumber: r.startLine,
      symbolName: r.itemName,
      symbolType: r.itemType,
      isUsed: "true",
      usageStatus: "referenced",
      // null: used by convention or as an entry point, not counted.
      referenceCount: r.referenceCount ?? null,
      referencedBy: listed(r.referencedBy),
      confidence: null,
      evidence: r.referenceCount === null || r.referenceCount === undefined ? `used by convention or as an entry point: ${listed(r.referencedBy)}` : `referenced by: ${listed(r.referencedBy)}`,
      deletionRisk: "high",
      aiSummary: "Not applicable (referenced item).",
      recommendedAction: "keep",
      reviewStatus: "not_applicable",
      removalStatus: "retained",
    });
  }

  // Unused-code findings.
  for (const { id, data: f } of [...input.codeFindings].sort((a, b) => a.data.filePath.localeCompare(b.data.filePath) || a.data.startLine - b.data.startLine)) {
    const usage = usageOf(f);
    const weak = f.related.filter((r) => WEAK_REFERENCE.test(r.note)).map((r) => `${r.path}${r.line ? `:${r.line}` : ""} (${r.note})`);
    rows.push({
      ...common,
      filePath: f.filePath,
      lineNumber: f.startLine,
      symbolName: f.symbol ?? (f.kind === "unused_file" ? f.filePath.split("/").pop()! : `${f.filePath}:${f.startLine}`),
      symbolType: itemTypeFor(f),
      // false only with strong evidence (stored on the finding); otherwise unknown.
      isUsed: triState(f.isUsed),
      usageStatus: usage.usageStatus,
      referenceCount: f.referenceCount ?? null,
      referencedBy: listed(weak),
      confidence: confidenceCell(f.confidence),
      evidence: [`rule ${f.rule}`, `lines ${f.startLine}-${f.endLine}`, ...f.reasons.map((r) => r.message), ...f.limitations.slice(0, 2), ...f.checked.slice(0, 3)].join("; "),
      deletionRisk: f.deletionRisk,
      aiSummary: aiSummaryText(f.aiSummary, aiStatus),
      // Deterministic: the AI recommendation is shown in aiSummary and never drives deletion.
      recommendedAction: RECOMMENDED[f.proposedAction],
      reviewStatus: f.status,
      removalStatus: removalStatusFor(f, input.cleanup?.get(id) ?? null),
    });
  }
  return [scanStatusRow(input, { flags: input.flagStates.length, findings: input.codeFindings.length, referenced: input.referenced?.length ?? 0 }), ...rows];
}

export function rowsToCsv(rows: readonly ReportRow[]): string {
  const lines = [SCAN_REPORT_COLUMNS.join(","), ...rows.map((r) => SCAN_REPORT_COLUMNS.map((c) => csvCell(r[c])).join(","))];
  return CSV_BOM + lines.join("\r\n") + "\r\n";
}

export function scanReportCsv(input: ScanReportInput): { csv: string; rows: number } {
  const rows = scanReportRows(input);
  return { csv: rowsToCsv(rows), rows: rows.length };
}

export function scanReportFileName(repositoryFullName: string, scanId: string): string {
  const repo = repositoryFullName.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);
  return `scancodeflag-${repo}-${scanId.slice(0, 24)}.csv`;
}

/** Server-only object path (Storage rules: members may read, only the server writes). */
export function scanReportPath(organizationId: string, scanId: string): string {
  return `organizations/${organizationId}/reports/scan-${scanId}.csv`;
}
