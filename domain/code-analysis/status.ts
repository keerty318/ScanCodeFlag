import type { CodeFindingKind, EvidenceLevel } from "@/domain/code-analysis/kinds";

/**
 * Usage statuses, from static evidence only (never from missing runtime logs):
 *
 *   referenced              recognized references were found
 *   confirmed_unused        a module-scoped name (import binding, private
 *                           module-level declaration) with no reference
 *                           anywhere in its module, in a module that doesn't
 *                           evaluate code dynamically and doesn't use the name
 *                           in strings. Scope rules guarantee nothing outside
 *                           the module can refer to it.
 *   potentially_unused      no recognized reference within the analysed
 *                           repository; it may still be used externally or
 *                           dynamically
 *   potentially_unreachable control flow can't reach it
 *   unable_to_determine     the analysis can't tell (weak evidence, duplicates)
 *
 * isReferenced: true / false (no recognized references in the analysis scope;
 * not proof of safety) / unknown.
 */
export const USAGE_STATUSES = ["referenced", "confirmed_unused", "potentially_unused", "potentially_unreachable", "unable_to_determine"] as const;
export type UsageStatus = (typeof USAGE_STATUSES)[number];
export type IsReferenced = "true" | "false" | "unknown";

export function usageStatusFor(f: { kind: CodeFindingKind; evidence: EvidenceLevel; confirmable?: boolean }): { usageStatus: UsageStatus; isReferenced: IsReferenced } {
  if (f.kind === "duplicate_definition") return { usageStatus: "unable_to_determine", isReferenced: "unknown" };
  if (f.kind === "unreachable_code") return { usageStatus: "potentially_unreachable", isReferenced: "false" };
  if (f.evidence === "weak") return { usageStatus: "unable_to_determine", isReferenced: "unknown" };
  if (f.confirmable && f.evidence === "strong" && (f.kind === "unused_import" || f.kind === "unused_declaration")) {
    return { usageStatus: "confirmed_unused", isReferenced: "false" };
  }
  return { usageStatus: "potentially_unused", isReferenced: "false" };
}
