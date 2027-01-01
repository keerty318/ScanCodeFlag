#!/usr/bin/env node
/**
 * Scans a local directory for feature-flag references.
 *   npm run scan -- ./path/to/repo [--json] [--min-confidence=0.7] [--function=checkFlag]
 * Deterministic: no network, no AI.
 */
import { stat } from "node:fs/promises";
// Concrete modules (not the barrel): tsx loads project .ts as CommonJS, where `export *` re-exports
// aren't visible to ESM named imports.
import { CustomPatternError } from "@/domain/detection/detectors/custom";
import { DetectionEngine } from "@/domain/detection/engine";
import { CliUsageError, SCAN_USAGE, formatReport, parseScanArgs } from "@/lib/detection/cli";
import { LocalDirectorySource } from "@/lib/detection/local-directory-source";

try {
  const options = parseScanArgs(process.argv.slice(2));
  if (options === "help") {
    console.log(SCAN_USAGE);
    process.exit(0);
  }
  if (!(await stat(options.directory).catch(() => null))?.isDirectory()) {
    throw new CliUsageError(`Not a directory: ${options.directory}`);
  }
  const engine = new DetectionEngine({
    custom: { functionNames: options.functionNames, patterns: options.patterns },
    includeGlobs: options.include.length ? options.include : undefined,
    excludeGlobs: options.exclude,
    minConfidence: options.minConfidence,
  });
  const report = await engine.scanRepository(new LocalDirectorySource(options.directory));
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
} catch (error) {
  if (error instanceof CliUsageError || error instanceof CustomPatternError) {
    console.error(`Error: ${error.message}\n\n${SCAN_USAGE}`);
    process.exit(2);
  }
  throw error;
}
