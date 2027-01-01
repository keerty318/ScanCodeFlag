import { matchesAny } from "@/domain/detection/glob";
import { findKeyOccurrences, isDynamicFlagCall } from "@/domain/patches/flag-matcher";
import { applyEdits, removeNewlyUnusedImports } from "@/domain/patches/imports";
import { DEFAULT_RULES, type RuleResult, type TransformationRule } from "@/domain/patches/rules";
import { isDeclarationFile, languageFor, lineOf, parseSource, scriptKindFor, syntaxErrors, ts, walk } from "@/domain/patches/typescript-ast";
import type { AppliedTransformation, FileTransformResult, PatchContext, PatchIssue, TextEdit } from "@/domain/patches/types";

export const MAX_FILE_BYTES = 512 * 1024;
const MAX_PASSES = 10;

/**
 * Applies transformation rules to one file until no flag checks remain. A file
 * is either fully transformed or left untouched: any unsafe or unsupported
 * reference skips the whole file (no partial cleanups).
 */
export class PatchGenerator {
  constructor(private readonly rules: readonly TransformationRule[] = DEFAULT_RULES) {}

  transformFile(path: string, original: string | null, ctx: PatchContext): FileTransformResult {
    const language = languageFor(path);
    const base = { path, language, original: original ?? "", updated: original ?? "", transformations: [] as AppliedTransformation[], removedImports: [] as string[] };
    const skip = (issues: PatchIssue[]): FileTransformResult => ({ ...base, updated: base.original, status: "skipped", issues, transformations: [], removedImports: [] });

    if (original === null) return skip([{ code: "FILE_UNREADABLE", message: "The file could not be read from the repository." }]);
    if (original.length > MAX_FILE_BYTES) return skip([{ code: "FILE_TOO_LARGE", message: `Files over ${MAX_FILE_BYTES / 1024} KB are not changed automatically.` }]);
    if (!scriptKindFor(path)) return skip([{ code: "UNSUPPORTED_LANGUAGE", message: `Automatic cleanup supports JavaScript and TypeScript; ${language} files need a manual change.` }]);
    if (isDeclarationFile(path) || matchesAny(path, ctx.publicApiPaths)) {
      return skip([{ code: "PUBLIC_API_IMPACT", message: "The file is a declaration or public API file." }]);
    }
    const parseProblems = syntaxErrors(path, original);
    if (parseProblems.length) {
      return skip([{ code: "PARSE_ERROR", message: `The file doesn't parse cleanly (${parseProblems[0]!.message}), so it can't be transformed safely.`, line: parseProblems[0]!.line }]);
    }

    const initial = parseSource(path, original);
    const dynamic: PatchIssue[] = [];
    walk(initial, (n) => {
      if (isDynamicFlagCall(n)) dynamic.push({ code: "DYNAMIC_FLAG_NAME", message: "A flag check with a computed name could evaluate this flag.", line: lineOf(initial, n.getStart(initial)) });
    });
    if (dynamic.length) return skip(dynamic);
    if (!findKeyOccurrences(initial, ctx.flagKey).length) {
      return { ...base, status: "unchanged", issues: [{ code: "FLAG_NOT_FOUND", message: "The flag is no longer referenced in this file." }] };
    }

    let text = original;
    const transformations: AppliedTransformation[] = [];
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const sourceFile = parseSource(path, text);
      const edits: TextEdit[] = [];
      const issues: PatchIssue[] = [];
      const visit = (node: ts.Node) => {
        for (const rule of this.rules) {
          const result: RuleResult | null = rule.apply(node, { sourceFile, text, key: ctx.flagKey, value: ctx.value });
          if (!result) continue;
          if (result.kind === "unsafe") issues.push(result.issue);
          else {
            edits.push(result.edit);
            transformations.push({ rule: rule.id, line: result.line, description: result.description });
          }
          return; // matched: nested checks are handled in the next pass
        }
        node.forEachChild(visit);
      };
      visit(sourceFile);
      if (issues.length) return skip(pass === 0 ? issues : issues.map((i) => ({ ...i, message: `${i.message} (after earlier simplifications)` })));
      if (!edits.length) break;
      text = applyEdits(text, edits);
      if (pass === MAX_PASSES - 1) return skip([{ code: "MAX_PASSES", message: "The file needed too many simplification passes." }]);
    }

    const finalFile = parseSource(path, text);
    const leftovers = findKeyOccurrences(finalFile, ctx.flagKey);
    if (leftovers.length) {
      // Map back to the original for line numbers people can find.
      const originalLines = findKeyOccurrences(initial, ctx.flagKey).map((n) => lineOf(initial, n.getStart(initial)));
      return skip(
        (originalLines.length ? originalLines : [0]).slice(0, 10).map((line) => ({
          code: "UNSUPPORTED_REFERENCE" as const,
          message: "This reference isn't a supported flag check (for example, the value is stored in a variable or passed along).",
          ...(line ? { line } : {}),
        })),
      );
    }

    const cleaned = removeNewlyUnusedImports(path, original, text);
    return { ...base, status: "changed", updated: cleaned.text, issues: [], transformations, removedImports: cleaned.removed };
  }
}
