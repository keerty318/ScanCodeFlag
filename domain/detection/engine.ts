import { analyzeConditional, conditionStatementStart } from "@/domain/detection/conditional";
import { isSecretPath } from "@/domain/detection/secret-paths";
import { configFormatFor, isDependencyManifest, scanConfigFile, scanDependencyManifest, type SdkDependency } from "@/domain/detection/config-files";
import { DETECTOR_PRIORITY, defaultDetectors, type CustomPatternConfig } from "@/domain/detection/detectors";
import { matchesAny } from "@/domain/detection/glob";
import { adapterForPath, enclosingScopes, goReceiverAt } from "@/domain/detection/languages/adapters";
import { position } from "@/domain/detection/languages/lexer";
import type {
  Declaration,
  Detection,
  FeatureFlagDetector,
  FlagRelation,
  FlagSummary,
  PreparedFile,
  RawMatch,
  ScanReport,
  UnresolvedReference,
} from "@/domain/detection/types";
import type { RepositorySource } from "@/domain/detection/sources";
import { redactSecrets } from "@/domain/security/redact";

export interface DetectionEngineOptions {
  detectors?: FeatureFlagDetector[];
  custom?: CustomPatternConfig;
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
  maxFileBytes?: number;
  /** Drop detections below this confidence. */
  minConfidence?: number;
}

export const DEFAULT_EXCLUDES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/.next/**",
  "**/coverage/**",
  "**/*.min.js",
  "**/*.d.ts",
  "**/__pycache__/**",
  "**/.venv/**",
  "**/venv/**",
  "**/site-packages/**",
  "**/.tox/**",
  "**/__generated__/**",
  "**/*.generated.*",
  "**/*.min.css",
  "**/*.map",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/poetry.lock",
  "**/Pipfile.lock",
];

const TEST_PATH = /(^|\/)(__tests__|tests?|spec|testdata)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|Test\.java$/;
/** References in tests usually mirror production ones; count them, trust them less. */
const TEST_CONFIDENCE_FACTOR = 0.85;
const MAX_SNIPPET = 300;

/** The source line, with credential-like values masked: snippets are persisted and shown to every member. */
function snippet(file: PreparedFile, line: number, flagKey?: string): string {
  const start = file.lineStarts[line - 1]!;
  const end = file.lineStarts[line] ?? file.content.length;
  const text = file.content.slice(start, end).trim();
  return redactSecrets(text, { preserve: flagKey ? [flagKey] : [] }).slice(0, MAX_SNIPPET);
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Runs language adapters + detectors over files, de-duplicates overlapping
 * matches, enriches them with scope and conditional context, and aggregates
 * references per flag.
 */
export class DetectionEngine {
  private readonly detectors: FeatureFlagDetector[];
  private readonly include: readonly string[];
  private readonly exclude: readonly string[];
  private readonly maxFileBytes: number;
  private readonly minConfidence: number;

  constructor(options: DetectionEngineOptions = {}) {
    this.detectors = options.detectors ?? defaultDetectors(options.custom);
    this.include = options.includeGlobs ?? ["**/*"];
    this.exclude = [...DEFAULT_EXCLUDES, ...(options.excludeGlobs ?? [])];
    this.maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
    this.minConfidence = options.minConfidence ?? 0;
  }

  /** Whether a path is scanned at all (language support + include/exclude globs). */
  shouldScan(path: string): boolean {
    const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
    // Files that commonly hold credentials are never read.
    if (isSecretPath(normalized)) return false;
    return this.isSupported(normalized) && matchesAny(normalized, this.include) && !matchesAny(normalized, this.exclude);
  }

  /** A language or configuration format the scanner can read (regardless of include/exclude settings). */
  isSupported(path: string): boolean {
    const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
    return adapterForPath(normalized) !== null || configFormatFor(normalized) !== null;
  }

  /** Excluded by the default or configured exclude globs (node_modules, dist, build, …). */
  isExcluded(path: string): boolean {
    return matchesAny(path.replace(/\\/g, "/").replace(/^\.\//, ""), this.exclude);
  }

  /**
   * Dependency manifests (package.json, requirements.txt, go.mod, pom.xml, ...) read for flag SDKs.
   * They're metadata, not scanned content, so only the exclude globs apply.
   */
  isManifest(path: string): boolean {
    const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
    return isDependencyManifest(normalized) && !matchesAny(normalized, this.exclude);
  }

  scanManifest(path: string, content: string): SdkDependency[] {
    return scanDependencyManifest(path, content);
  }

  /** Scans one file. `references` is per-file here; scanRepository recomputes it across files. */
  scanFile(path: string, content: string): FileScanResult {
    const adapter = adapterForPath(path);
    if (!adapter) {
      // Configuration files: declarations only (parsed as data, never evaluated).
      if (!configFormatFor(path)) return { detections: [], unresolved: [], declarations: [], relations: [], malformedConfig: false };
      const config = scanConfigFile(path, content);
      const inTest = TEST_PATH.test(path.replace(/\\/g, "/"));
      return {
        detections: [],
        unresolved: [],
        declarations: config.declarations.map((d) => ({ ...d, inTest })),
        relations: [],
        malformedConfig: config.malformed,
      };
    }
    const file = adapter.prepare(path, content);

    // 1. Collect matches from every applicable detector.
    const raw: RawMatch[] = [];
    const rawUnresolved: { index: number; method: string; reason: UnresolvedReference["reason"] }[] = [];
    for (const detector of this.detectors) {
      if (detector.languages !== "all" && !detector.languages.includes(file.language)) continue;
      const { matches, unresolved } = detector.detect(file);
      raw.push(...matches);
      rawUnresolved.push(...unresolved.map((u) => ({ index: u.index, method: `${u.detector}:${u.pattern}`, reason: u.reason })));
    }

    // 2. De-duplicate: one detection per key occurrence; provider-specific beats generic.
    const best = new Map<string, RawMatch>();
    for (const m of raw) {
      const id = `${m.index}:${m.flagKey}`;
      const current = best.get(id);
      const rank = (x: RawMatch) => x.confidence * 10 + (DETECTOR_PRIORITY[x.detector] ?? 0);
      if (!current || rank(m) > rank(current)) best.set(id, m);
    }

    const isTest = TEST_PATH.test(path.replace(/\\/g, "/"));
    const detections: Detection[] = [];
    const statementOf = new Map<Detection, number>();
    for (const m of [...best.values()].sort((a, b) => a.index - b.index)) {
      const { line, column } = position(file.lineStarts, m.index);
      const conditional = analyzeConditional(file, m.index);
      let confidence = m.confidence + (conditional.kind !== "none" && conditional.kind !== "assignment" ? 0.03 : 0);
      if (isTest) confidence *= TEST_CONFIDENCE_FACTOR;
      confidence = round(Math.min(1, confidence));
      if (confidence < this.minConfidence) continue;
      const scope = enclosingScopes(file.scopes, m.index);
      detections.push({
        flagKey: m.flagKey,
        sourceFile: path,
        lineNumber: line,
        column,
        codeSnippet: snippet(file, line, m.flagKey),
        language: file.language,
        detectionMethod: `${m.detector}:${m.pattern}`,
        surroundingFunction: scope.fn,
        surroundingClass: scope.cls ?? goReceiverAt(file, scope.fn, m.index),
        conditionalBehavior: conditional,
        inTest: isTest,
        references: 0,
        confidence,
      });
      statementOf.set(detections[detections.length - 1]!, conditionStatementStart(file, m.index));
    }

    // 3. Unresolved (dynamic) references, once per line, unless a key was resolved on that line.
    const resolvedLines = new Set(detections.map((d) => d.lineNumber));
    const unresolvedByLine = new Map<number, UnresolvedReference>();
    for (const u of rawUnresolved) {
      const { line } = position(file.lineStarts, u.index);
      if (resolvedLines.has(line) || unresolvedByLine.has(line)) continue;
      unresolvedByLine.set(line, {
        sourceFile: path,
        lineNumber: line,
        codeSnippet: snippet(file, line),
        language: file.language,
        detectionMethod: u.method,
        reason: u.reason,
      });
    }

    return {
      detections: withReferenceCounts(detections),
      unresolved: [...unresolvedByLine.values()],
      declarations: [],
      relations: sameConditionRelations(detections, statementOf),
      malformedConfig: false,
    };
  }

  async scanRepository(
    source: RepositorySource,
    options: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
  ): Promise<ScanReport> {
    const started = Date.now();
    const listed = await source.listFiles();
    const files = listed.filter((f) => this.shouldScan(f.path));
    const listedTotal = files.length;
    const detections: Detection[] = [];
    const unresolved: UnresolvedReference[] = [];
    const declarations: Declaration[] = [];
    const relations: FlagRelation[] = [];
    const dependencies: SdkDependency[] = [];
    for (const m of listed.filter((f) => this.isManifest(f.path))) {
      if (m.size !== null && m.size > this.maxFileBytes) continue;
      const content = await source.readFile(m.path);
      if (content !== null) dependencies.push(...this.scanManifest(m.path, content));
    }
    let filesScanned = 0;
    let filesSkipped = 0;
    let bytesScanned = 0;

    for (const [i, f] of files.entries()) {
      if (options.signal?.aborted) throw new Error("Scan aborted");
      if (f.size !== null && f.size > this.maxFileBytes) {
        filesSkipped++;
        continue;
      }
      const content = await source.readFile(f.path);
      if (content === null || content.length > this.maxFileBytes) {
        filesSkipped++;
        continue;
      }
      const result = this.scanFile(f.path, content);
      detections.push(...result.detections);
      unresolved.push(...result.unresolved);
      declarations.push(...result.declarations);
      relations.push(...result.relations);
      filesScanned++;
      bytesScanned += content.length;
      options.onProgress?.(i + 1, listedTotal);
    }

    const counted = withReferenceCounts(detections);
    return {
      detections: counted,
      flags: summarize(counted),
      unresolved,
      declarations,
      relations,
      dependencies,
      stats: { filesScanned, filesSkipped, bytesScanned, durationMs: Date.now() - started },
    };
  }
}

export interface FileScanResult {
  detections: Detection[];
  unresolved: UnresolvedReference[];
  /** Configuration files only. */
  declarations: Declaration[];
  relations: FlagRelation[];
  /** A configuration file couldn't be parsed (it was skipped). */
  malformedConfig: boolean;
}

/** Conditional uses a relation can describe (not plain assignments or arguments). */
const CONDITIONAL_KINDS = new Set(["if", "else-if", "switch", "loop", "ternary", "logical", "return"]);

/** Different flags read in the same conditional statement, recorded in both directions. */
function sameConditionRelations(detections: Detection[], statementOf: Map<Detection, number>): FlagRelation[] {
  const byStatement = new Map<number, Detection[]>();
  for (const d of detections) {
    if (!CONDITIONAL_KINDS.has(d.conditionalBehavior.kind)) continue;
    const start = statementOf.get(d)!;
    byStatement.set(start, [...(byStatement.get(start) ?? []), d]);
  }
  const out: FlagRelation[] = [];
  const seen = new Set<string>();
  for (const group of byStatement.values()) {
    for (const a of group) {
      for (const b of group) {
        if (a.flagKey === b.flagKey) continue;
        const id = [a.flagKey, b.flagKey, a.sourceFile, a.lineNumber].join("\u0000");
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ flagKey: a.flagKey, relatedKey: b.flagKey, kind: "same_condition", sourceFile: a.sourceFile, lineNumber: a.lineNumber });
      }
    }
  }
  return out;
}

function withReferenceCounts(detections: Detection[]): Detection[] {
  const counts = new Map<string, number>();
  for (const d of detections) counts.set(d.flagKey, (counts.get(d.flagKey) ?? 0) + 1);
  return detections.map((d) => ({ ...d, references: counts.get(d.flagKey)! }));
}

function summarize(detections: Detection[]): FlagSummary[] {
  const byKey = new Map<string, Detection[]>();
  for (const d of detections) byKey.set(d.flagKey, [...(byKey.get(d.flagKey) ?? []), d]);
  return [...byKey.entries()]
    .map(([flagKey, refs]) => ({
      flagKey,
      references: refs.length,
      files: [...new Set(refs.map((r) => r.sourceFile))].sort(),
      languages: [...new Set(refs.map((r) => r.language))].sort(),
      detectionMethods: [...new Set(refs.map((r) => r.detectionMethod))].sort(),
      maxConfidence: Math.max(...refs.map((r) => r.confidence)),
    }))
    .sort((a, b) => b.references - a.references || a.flagKey.localeCompare(b.flagKey));
}
