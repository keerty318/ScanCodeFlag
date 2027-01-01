import type { CustomPattern } from "@/domain/detection/detectors";
import type { ScanReport } from "@/domain/detection/types";

/** Pure argument parsing and formatting for scripts/scan-cli.mts (unit-tested). */

export interface ScanCliOptions {
  directory: string;
  json: boolean;
  minConfidence: number;
  functionNames: string[];
  patterns: CustomPattern[];
  include: string[];
  exclude: string[];
}

export const SCAN_USAGE = `Usage: npm run scan -- <directory> [options]

Options:
  --json                    Print the full report as JSON
  --min-confidence=<0-1>    Drop detections below this confidence (default 0)
  --function=<name>         Extra flag helper, e.g. --function=checkFlag (repeatable)
  --pattern=<name>=<regex>  Custom regex with a (?<key>...) group (repeatable)
  --include=<glob>          Only scan matching paths (repeatable)
  --exclude=<glob>          Skip matching paths (repeatable)
  --help                    Show this help`;

export class CliUsageError extends Error {}

export function parseScanArgs(argv: string[]): ScanCliOptions | "help" {
  const options: ScanCliOptions = {
    directory: "",
    json: false,
    minConfidence: 0,
    functionNames: [],
    patterns: [],
    include: [],
    exclude: [],
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--json") options.json = true;
    else if (arg.startsWith("--min-confidence=")) {
      const value = Number(arg.slice("--min-confidence=".length));
      if (!(value >= 0 && value <= 1)) throw new CliUsageError("--min-confidence must be between 0 and 1");
      options.minConfidence = value;
    } else if (arg.startsWith("--function=")) options.functionNames.push(arg.slice("--function=".length));
    else if (arg.startsWith("--pattern=")) {
      const spec = arg.slice("--pattern=".length);
      const eq = spec.indexOf("=");
      if (eq < 1) throw new CliUsageError("--pattern must look like name=regex");
      options.patterns.push({ name: spec.slice(0, eq), regex: spec.slice(eq + 1) });
    } else if (arg.startsWith("--include=")) options.include.push(arg.slice("--include=".length));
    else if (arg.startsWith("--exclude=")) options.exclude.push(arg.slice("--exclude=".length));
    else if (arg.startsWith("-")) throw new CliUsageError(`Unknown option ${arg}`);
    else if (!options.directory) options.directory = arg;
    else throw new CliUsageError(`Unexpected argument ${arg}`);
  }
  if (!options.directory) throw new CliUsageError("A directory is required");
  return options;
}

export function formatReport(report: ScanReport): string {
  const out: string[] = [];
  const { stats } = report;
  out.push(
    `Scanned ${stats.filesScanned} files (${(stats.bytesScanned / 1024).toFixed(1)} KB, ${stats.filesSkipped} skipped) in ${stats.durationMs} ms`,
    `Found ${report.flags.length} flags in ${report.detections.length} references`,
    "",
  );
  for (const flag of report.flags) {
    out.push(`${flag.flagKey}  (${flag.references} ref${flag.references === 1 ? "" : "s"}, max confidence ${flag.maxConfidence})`);
    for (const d of report.detections.filter((x) => x.flagKey === flag.flagKey)) {
      const where = [d.surroundingClass, d.surroundingFunction].filter(Boolean).join(".");
      const how = d.conditionalBehavior.kind === "none" ? "" : ` ${d.conditionalBehavior.negated ? "!" : ""}${d.conditionalBehavior.kind}`;
      out.push(`  ${d.sourceFile}:${d.lineNumber}:${d.column}  ${d.detectionMethod}${how}${where ? `  in ${where}` : ""}  [${d.confidence}]`);
    }
  }
  if (report.unresolved.length) {
    out.push("", `Unresolved (dynamic) references: ${report.unresolved.length}`);
    for (const u of report.unresolved) out.push(`  ${u.sourceFile}:${u.lineNumber}  ${u.reason}  ${u.codeSnippet}`);
  }
  return out.join("\n");
}
