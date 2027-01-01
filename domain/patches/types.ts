/**
 * Cleanup patch engine types. The engine is conservative by design: it only
 * rewrites code it fully understands and reports everything else as an issue
 * that requires manual review.
 */

/** Bump when transformation behaviour changes; stored with every patch. */
export const PATCH_ENGINE_VERSION = "patch-engine-v1";
export const CODE_CLEANUP_ENGINE_VERSION = "code-cleanup-v1";

/** Which value the flag is permanently resolved to (from production evidence). */
export type ResolvedValue = boolean;

export interface PatchIssue {
  code: PatchIssueCode;
  message: string;
  /** 1-based line in the original file, when applicable. */
  line?: number;
}

export const PATCH_ISSUE_CODES = [
  // patch-level blockers (no patch is generated)
  "NOT_ELIGIBLE_CLASSIFICATION",
  "FINDING_NOT_TRIAGED",
  "LOW_CONFIDENCE",
  "INCOMPLETE_USAGE_DATA",
  "UNKNOWN_FLAG_VALUE",
  "CONFLICTING_ENVIRONMENTS",
  "PROTECTED_FLAG_TYPE",
  "HIGH_RISK",
  "NO_CODE_REFERENCES",
  "REFERENCES_INCOMPLETE",
  "TOO_MANY_FILES",
  // file-level reasons (the file is left unchanged)
  "FILE_NOT_APPROVED",
  "FILE_UNREADABLE",
  "FILE_TOO_LARGE",
  "UNSUPPORTED_LANGUAGE",
  "PARSE_ERROR",
  "DYNAMIC_FLAG_NAME",
  "UNSUPPORTED_REFERENCE",
  "MULTIPLE_CONDITIONS",
  "PUBLIC_API_IMPACT",
  "UNREACHABLE_CODE",
  "SCOPE_CONFLICT",
  "MULTILINE_TEMPLATE",
  "NON_BLOCK_PARENT",
  "FLAG_NOT_FOUND",
  "MAX_PASSES",
  "UNSAFE_PATH",
  // reviewer warnings (the patch is still generated)
  "BASE_MOVED_SINCE_SCAN",
  "NO_BASE_COMMIT",
  // validation failures
  "VALIDATION_FAILED",
] as const;
export type PatchIssueCode = (typeof PATCH_ISSUE_CODES)[number];

/** A replacement of original text [start, end) with `text`. */
export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

export interface AppliedTransformation {
  rule: string;
  /** 1-based line of the flag check in the source the rule ran on. */
  line: number;
  description: string;
}

export type FileStatus = "changed" | "unchanged" | "skipped";

export interface FileTransformResult {
  path: string;
  language: string;
  status: FileStatus;
  original: string;
  updated: string;
  issues: PatchIssue[];
  transformations: AppliedTransformation[];
  /** Imports removed because the cleanup made them unused. */
  removedImports: string[];
}

export interface PatchContext {
  flagKey: string;
  /** The value production always serves; the code path for it is kept. */
  value: ResolvedValue;
  /** Glob patterns of files whose exports are public API (never auto-modified). */
  publicApiPaths: readonly string[];
}
