import { findKeyOccurrences } from "@/domain/patches/flag-matcher";
import { referencedNames } from "@/domain/patches/imports";
import type { FileDiff } from "@/domain/patches/diff";
import { parseSource, syntaxErrors } from "@/domain/patches/typescript-ast";
import type { FileTransformResult } from "@/domain/patches/types";

/**
 * Independent checks on every changed file, run after generation. A patch can
 * only be approved when every check passes for every changed file.
 */

export const VALIDATION_CHECKS = [
  "APPROVED_FILE",
  "SYNTAX_VALID",
  "FLAG_REMOVED",
  "NO_NEW_IDENTIFIERS",
  "ONLY_REMOVALS",
  "DIFF_NOT_EMPTY",
] as const;
export type ValidationCheckCode = (typeof VALIDATION_CHECKS)[number];

export interface ValidationCheck {
  code: ValidationCheckCode;
  path: string;
  passed: boolean;
  message: string;
}

export interface ValidationReport {
  passed: boolean;
  checks: ValidationCheck[];
}

const DESCRIPTIONS: Record<ValidationCheckCode, [ok: string, fail: string]> = {
  APPROVED_FILE: ["The file was selected for cleanup.", "The file was not selected for cleanup."],
  SYNTAX_VALID: ["The changed file parses without syntax errors.", "The changed file has syntax errors"],
  FLAG_REMOVED: ["No references to the flag remain.", "References to the flag remain."],
  NO_NEW_IDENTIFIERS: ["No new identifiers were introduced.", "The change introduces identifiers that weren't in the original file"],
  ONLY_REMOVALS: ["Every added line repeats code that was already in the file (re-indented).", "The change adds code that wasn't in the original file."],
  DIFF_NOT_EMPTY: ["The file has changes.", "The file has no changes."],
};

/** Normalised (whitespace-trimmed) line content. */
const norm = (line: string) => line.trim();

export class PatchValidationService {
  validateFile(result: FileTransformResult, diff: FileDiff, approvedFiles: ReadonlySet<string>, flagKey: string): ValidationCheck[] {
    const check = (code: ValidationCheckCode, passed: boolean, detail = ""): ValidationCheck => ({
      code,
      path: result.path,
      passed,
      message: passed ? DESCRIPTIONS[code][0] : `${DESCRIPTIONS[code][1]}${detail ? `: ${detail}` : ""}.`.replace(/\.\.$/, "."),
    });
    const checks: ValidationCheck[] = [];
    checks.push(check("APPROVED_FILE", approvedFiles.has(result.path)));

    const errors = syntaxErrors(result.path, result.updated);
    checks.push(check("SYNTAX_VALID", errors.length === 0, errors[0] ? `line ${errors[0].line}: ${errors[0].message}` : ""));

    const updatedFile = parseSource(result.path, result.updated);
    checks.push(check("FLAG_REMOVED", findKeyOccurrences(updatedFile, flagKey).length === 0));

    const before = referencedNames(parseSource(result.path, result.original));
    const introduced = [...referencedNames(updatedFile).keys()].filter((n) => !before.has(n));
    checks.push(check("NO_NEW_IDENTIFIERS", introduced.length === 0, introduced.slice(0, 5).join(", ")));

    // Cleanup only deletes code; added lines may only be re-indented copies of removed lines,
    // or a removed line shortened (e.g. "} else {" → "}" style edits, "x ? a : b" → "a").
    const removed = diff.text
      .split("\n")
      .filter((l) => l.startsWith("-") && !l.startsWith("---"))
      .map((l) => norm(l.slice(1)));
    const added = diff.text
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => norm(l.slice(1)));
    const pool = removed.join("\n");
    const novel = added.filter((line) => line !== "" && !removed.includes(line) && !isSubsequenceOfRemoved(line, pool));
    checks.push(check("ONLY_REMOVALS", novel.length === 0, novel[0] ? `“${novel[0].slice(0, 80)}”` : ""));

    checks.push(check("DIFF_NOT_EMPTY", diff.additions + diff.deletions > 0));
    return checks;
  }

  report(checks: ValidationCheck[]): ValidationReport {
    return { passed: checks.length > 0 && checks.every((c) => c.passed), checks };
  }
}

/** True when every token of `line` appears, in order, in the removed text (a shortened line). */
function isSubsequenceOfRemoved(line: string, removed: string): boolean {
  const tokens = line.match(/[A-Za-z_$][\w$]*|\d+|\S/g) ?? [];
  let from = 0;
  for (const token of tokens) {
    const i = removed.indexOf(token, from);
    if (i === -1) return false;
    from = i + token.length;
  }
  return true;
}
