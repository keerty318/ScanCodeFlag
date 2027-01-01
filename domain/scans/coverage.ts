import { DEFAULT_EXCLUDES, type DetectionEngine } from "@/domain/detection/engine";
import { matchesAny } from "@/domain/detection/glob";
import { isSecretPath } from "@/domain/detection/secret-paths";

export { isSecretPath };

/**
 * File coverage: what a scan did with every file on the branch. Each file is
 * discovered, then either skipped (with a reason) or eligible; eligible files
 * are analyzed or failed (with a reason). Counts and reasons are persisted so
 * a scan never claims more coverage than it had.
 */

export const SKIP_REASONS = [
  "possible_secret",
  "binary_or_media",
  "vendored_or_generated",
  "excluded_by_settings",
  "unsupported_language",
  "too_large",
] as const;
export const FAIL_REASONS = ["unreadable", "too_large", "binary_content", "parse_error"] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];
export type FailReason = (typeof FAIL_REASONS)[number];

export const COVERAGE_REASON_LABELS: Record<SkipReason | FailReason, string> = {
  possible_secret: "May contain secrets (never read)",
  binary_or_media: "Binary or media file",
  vendored_or_generated: "Dependencies, build output or generated code",
  excluded_by_settings: "Excluded by the include/exclude settings",
  unsupported_language: "Language not analysed",
  too_large: "Too large to analyse",
  unreadable: "Couldn't be read from GitHub",
  binary_content: "Binary content",
  parse_error: "Couldn't be parsed (feature flags were still detected; unused-code analysis skipped)",
};

const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|psd|svgz|mp[34]|m4a|wav|ogg|webm|mov|avi|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|exe|dll|so|dylib|bin|o|a|wasm|pdf|docx?|xlsx?|pptx?|sqlite3?|db|pyc|pyo)$/i;

/**
 * Project configuration the code analysis needs (tsconfig/jsconfig path aliases,
 * package.json entry points). Read for code analysis even though the flag
 * scanner ignores it.
 */
export const PROJECT_CONFIG = /(^|\/)(package\.json|(ts|js)config[\w.-]*\.json)$/i;

/** Dependencies, lockfiles and build output: never analysed by default. */
export const GENERATED_EXCLUDES = DEFAULT_EXCLUDES;

const LANGUAGES: [RegExp, string][] = [
  [/\.(ts|mts|cts)$/i, "typescript"],
  [/\.tsx$/i, "typescript"],
  [/\.(js|mjs|cjs|jsx)$/i, "javascript"],
  [/\.(py|pyi)$/i, "python"],
  [/\.go$/i, "go"],
  [/\.java$/i, "java"],
  [/\.(html?|xhtml)$/i, "html"],
  [/\.json$/i, "json"],
  [/\.ya?ml$/i, "yaml"],
  [/\.properties$/i, "properties"],
  [/\.(css|scss|sass|less)$/i, "css"],
  [/\.(md|mdx|rst|txt)$/i, "text"],
  [/\.rb$/i, "ruby"],
  [/\.php$/i, "php"],
  [/\.cs$/i, "csharp"],
  [/\.(kt|kts)$/i, "kotlin"],
  [/\.swift$/i, "swift"],
  [/\.rs$/i, "rust"],
  [/\.(c|h|cc|cpp|hpp|cxx)$/i, "c/c++"],
  [/\.(sh|bash|zsh|ps1)$/i, "shell"],
  [/\.sql$/i, "sql"],
  [/\.vue$/i, "vue"],
  [/\.svelte$/i, "svelte"],
  [/\.(toml|ini|cfg)$/i, "config"],
  [/(^|\/)\.env[^/]*$/i, "env"],
  [/(^|\/)(Dockerfile|Makefile|Procfile)$/, "build"],
];

/** Language by extension (and a shebang for extensionless scripts). */
export function languageOf(path: string, firstLine?: string): string {
  for (const [re, lang] of LANGUAGES) if (re.test(path)) return lang;
  if (firstLine?.startsWith("#!")) {
    if (/python/.test(firstLine)) return "python";
    if (/node|deno|bun/.test(firstLine)) return "javascript";
    if (/(ba|z)?sh/.test(firstLine)) return "shell";
  }
  return "other";
}

export type ListedClassification = { status: "eligible"; language: string } | { status: "skipped"; reason: SkipReason; language: string };

/** What happens to a listed file (before reading it). */
export function classifyListed(path: string, size: number | null, engine: DetectionEngine, maxFileBytes = 1024 * 1024): ListedClassification {
  const language = languageOf(path);
  if (isSecretPath(path)) return { status: "skipped", reason: "possible_secret", language };
  if (BINARY.test(path)) return { status: "skipped", reason: "binary_or_media", language };
  if (matchesAny(path, GENERATED_EXCLUDES)) return { status: "skipped", reason: "vendored_or_generated", language };
  if (PROJECT_CONFIG.test(path) && !engine.isExcluded(path) && (size === null || size <= maxFileBytes)) return { status: "eligible", language };
  // Plain CSS is parsed for what it loads and whether anything loads it (Sass/Less aren't parsed).
  if (/\.css$/i.test(path) && !engine.isExcluded(path) && (size === null || size <= maxFileBytes)) return { status: "eligible", language };
  if (!engine.shouldScan(path)) {
    return { status: "skipped", reason: engine.isExcluded(path) || engine.isSupported(path) ? "excluded_by_settings" : "unsupported_language", language };
  }
  if (size !== null && size > maxFileBytes) return { status: "skipped", reason: "too_large", language };
  return { status: "eligible", language };
}

/**
 * How deeply an analyzed file was analysed. Reading a file is not the same as analysing it:
 *   full        – unused-code analysis of its contents (JavaScript, TypeScript, Python, HTML)
 *   file_level  – parsed for what it loads and whether anything loads it, contents not checked (CSS)
 *   references  – read only for references to code and feature flags (JSON, YAML, config)
 *   flags_only  – scanned for feature flags only, no unused-code analysis (Go, Java, files too large to analyse)
 */
export const ANALYSIS_DEPTHS = ["full", "file_level", "references", "flags_only"] as const;
export type AnalysisDepth = (typeof ANALYSIS_DEPTHS)[number];

export const ANALYSIS_DEPTH_LABELS: Record<AnalysisDepth, string> = {
  full: "Unused-code analysis",
  file_level: "File references only (contents not analysed)",
  references: "Read for references only",
  flags_only: "Feature flags only (no unused-code analysis)",
};

/** Depth from what the unused-code analysis produced for the file (its summary type, or nothing). */
export function depthFor(summaryType: string | null): AnalysisDepth {
  if (summaryType === "module" || summaryType === "html") return "full";
  if (summaryType === "css") return "file_level";
  if (summaryType === "text") return "references";
  return "flags_only";
}

export interface CoverageEntry {
  path: string;
  language: string;
  status: "analyzed" | "skipped" | "failed";
  reason: SkipReason | FailReason | null;
  depth?: AnalysisDepth | null;
}

export interface CoverageSummary {
  discovered: number;
  eligible: number;
  analyzed: number;
  skipped: number;
  failed: number;
  byReason: Record<string, number>;
  /** Analyzed files per language. */
  byLanguage: Record<string, number>;
  /** Analyzed files per analysis depth (older scans: empty). */
  byDepth: Record<string, number>;
  listingTruncated: boolean;
  /** Every eligible file was analyzed and the listing was complete. */
  complete: boolean;
}

/** A coverage entry as stored (reasons are validated as plain strings). */
export type StoredCoverageEntry = Omit<CoverageEntry, "reason"> & { reason: string | null };

export function summarizeCoverage(
  entries: readonly (Pick<CoverageEntry, "language" | "status"> & { reason: string | null; depth?: string | null })[],
  discovered: number,
  listingTruncated: boolean,
): CoverageSummary {
  const byReason: Record<string, number> = {};
  const byLanguage: Record<string, number> = {};
  const byDepth: Record<string, number> = {};
  let analyzed = 0;
  let skipped = 0;
  let failed = 0;
  for (const e of entries) {
    if (e.status === "analyzed") {
      analyzed++;
      byLanguage[e.language] = (byLanguage[e.language] ?? 0) + 1;
      if (e.depth) byDepth[e.depth] = (byDepth[e.depth] ?? 0) + 1;
    } else {
      if (e.status === "skipped") skipped++;
      else failed++;
      const key = `${e.status}:${e.reason}`;
      byReason[key] = (byReason[key] ?? 0) + 1;
    }
  }
  return { discovered, eligible: analyzed + failed, analyzed, skipped, failed, byReason, byLanguage, byDepth, listingTruncated, complete: !listingTruncated && failed === 0 };
}

/**
 * The six coverage buckets shown for a scan, derived from what the scan stored:
 *   discovered          every file in the listing
 *   fullyAnalyzed       unused-code analysis of the file's contents
 *   partiallyAnalyzed   read, but only for file references, configuration or feature flags (see ANALYSIS_DEPTHS)
 *   unsupported         no analyzer for the language
 *   skipped             not read for another reason (secrets, binary, generated, settings, size)
 *   failed              eligible but couldn't be read or parsed
 * Scans recorded before analysis depths existed can't split analyzed files: full/partial are null.
 */
export interface CoverageBuckets {
  discovered: number;
  fullyAnalyzed: number | null;
  partiallyAnalyzed: number | null;
  unsupported: number;
  skipped: number;
  failed: number;
}

export function coverageBuckets(c: Pick<CoverageSummary, "discovered" | "analyzed" | "skipped" | "failed" | "byReason"> & { byDepth?: Record<string, number> }): CoverageBuckets {
  const depthKnown = !!c.byDepth && Object.keys(c.byDepth).length > 0;
  const full = depthKnown ? (c.byDepth!.full ?? 0) : null;
  const unsupported = c.byReason["skipped:unsupported_language"] ?? 0;
  return {
    discovered: c.discovered,
    fullyAnalyzed: full,
    partiallyAnalyzed: full === null ? null : Math.max(0, c.analyzed - full),
    unsupported,
    skipped: Math.max(0, c.skipped - unsupported),
    failed: c.failed,
  };
}
