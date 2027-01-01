/**
 * Deterministic feature-flag detection. No AI is involved in detection:
 * every result comes from a language adapter + pattern detector and carries
 * the method and confidence that produced it.
 */
import type { FlagDeclaration, SdkDependency } from "@/domain/detection/config-files";

export const LANGUAGES = ["javascript", "typescript", "python", "java", "go"] as const;
export type Language = (typeof LANGUAGES)[number];

export type ConditionalKind =
  | "if"
  | "else-if"
  | "ternary"
  | "logical"
  | "switch"
  | "loop"
  | "return"
  | "assignment"
  | "argument"
  | "none";

export interface ConditionalBehavior {
  /** How the flag value is used at this reference. */
  kind: ConditionalKind;
  /** The flag is negated (`!isEnabled(...)`, `not is_enabled(...)`). */
  negated: boolean;
  /** An else / else-if / elif branch follows the guarded block. */
  hasElse: boolean;
}

export interface Detection {
  flagKey: string;
  sourceFile: string;
  /** 1-based line of the flag key. */
  lineNumber: number;
  /** 1-based column of the flag key. */
  column: number;
  /** The trimmed source line (max 300 chars). */
  codeSnippet: string;
  language: Language;
  /** Detector id + pattern, e.g. "launchdarkly:variation". */
  detectionMethod: string;
  surroundingFunction: string | null;
  surroundingClass: string | null;
  conditionalBehavior: ConditionalBehavior;
  /** The file is a test (spec, __tests__, *_test.go, ...): evidence, but weighted lower. */
  inTest: boolean;
  /** Total references to this flag key across the scan (filled in by the engine). */
  references: number;
  /** 0–1. Provider-specific APIs score highest; heuristics (property access, booleans) lower. */
  confidence: number;
}

/** A flag-like call whose key can't be determined statically (e.g. a variable or template). */
export interface UnresolvedReference {
  sourceFile: string;
  lineNumber: number;
  codeSnippet: string;
  language: Language;
  detectionMethod: string;
  reason: "dynamic-key" | "computed-property" | "concatenation";
}

/** What detectors produce for one file before scope/conditional enrichment. */
export interface RawMatch {
  flagKey: string;
  /** Offset of the flag key in the file content. */
  index: number;
  detector: string;
  pattern: string;
  confidence: number;
}

export interface RawUnresolved {
  index: number;
  detector: string;
  pattern: string;
  reason: UnresolvedReference["reason"];
}

export interface Scope {
  kind: "function" | "class";
  name: string;
  /** Offsets [start, end) covering the declaration and its body. */
  start: number;
  end: number;
}

/** A source file after language-specific preparation; shared by all detectors. */
export interface PreparedFile {
  path: string;
  language: Language;
  /** Original content. */
  content: string;
  /** Content with comments replaced by spaces (same length; newlines kept). */
  code: string;
  /** Content with comments AND string contents replaced by spaces (for structure). */
  structure: string;
  /** Sorted [start, end) ranges of string literals, including quotes. */
  strings: [number, number][];
  scopes: Scope[];
  /** Offsets where each line starts. */
  lineStarts: number[];
}

export interface FeatureFlagDetector {
  readonly id: string;
  readonly name: string;
  /** Languages the detector understands; "all" for language-agnostic detectors. */
  readonly languages: readonly Language[] | "all";
  detect(file: PreparedFile): { matches: RawMatch[]; unresolved: RawUnresolved[] };
}

export interface FlagSummary {
  flagKey: string;
  references: number;
  files: string[];
  languages: Language[];
  detectionMethods: string[];
  maxConfidence: number;
}

/**
 * Two flags read in the same condition (`if (isEnabled("a") && isEnabled("b"))`).
 * Nested guards (a flag inside another flag's block) aren't detected.
 */
export interface FlagRelation {
  flagKey: string;
  relatedKey: string;
  kind: "same_condition";
  sourceFile: string;
  lineNumber: number;
}

/** A flag declared in a configuration file (see domain/detection/config-files.ts). */
export interface Declaration extends FlagDeclaration {
  inTest: boolean;
}

export interface ScanReport {
  detections: Detection[];
  flags: FlagSummary[];
  unresolved: UnresolvedReference[];
  /** Flag declarations in configuration files. Always set by the engine. */
  declarations?: Declaration[];
  relations?: FlagRelation[];
  /** Flag SDKs found in dependency manifests. */
  dependencies?: SdkDependency[];
  stats: {
    filesScanned: number;
    filesSkipped: number;
    bytesScanned: number;
    durationMs: number;
  };
}
