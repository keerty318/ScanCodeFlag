/** Unused-code finding kinds and cleanup actions. Dependency-free (safe for client bundles). */

export const CODE_FINDING_KINDS = [
  "unused_import",
  "unused_declaration",
  "unused_export",
  "unused_file",
  "unreachable_code",
  "duplicate_definition",
] as const;
export type CodeFindingKind = (typeof CODE_FINDING_KINDS)[number];

export const CLEANUP_ACTIONS = ["remove_import", "remove_declaration", "delete_file", "remove_unreachable", "review_only"] as const;
export type CleanupAction = (typeof CLEANUP_ACTIONS)[number];

export type EvidenceLevel = "strong" | "moderate" | "weak";
