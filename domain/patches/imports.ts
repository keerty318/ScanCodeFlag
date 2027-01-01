import { lineSpan } from "@/domain/patches/text";
import { parseSource, ts, walk } from "@/domain/patches/typescript-ast";
import type { TextEdit } from "@/domain/patches/types";

/**
 * Removes imports that the cleanup made unused. An import binding is removed
 * only if it was referenced in the original file and is no longer referenced
 * after the transformation, so pre-existing unused imports (unrelated code)
 * are left alone. Side-effect imports and re-exported names are never touched.
 */

/** Identifier references, excluding declarations-by-name (property names, import bindings…). */
export function referencedNames(sourceFile: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  walk(sourceFile, (node) => {
    if (!ts.isIdentifier(node)) return;
    const p = node.parent;
    if (!p) return;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return;
    if (ts.isPropertyAccessExpression(p) && p.name === node) return;
    if (ts.isQualifiedName(p) && p.right === node) return;
    if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p)) && p.name === node) return;
    if (ts.isJsxAttribute(p) && p.name === node) return;
    if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return;
    counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
  });
  return counts;
}

/** Names exported by `export { a, b }` (local re-exports keep their imports). */
function exportedLocalNames(sourceFile: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const s of sourceFile.statements) {
    if (ts.isExportDeclaration(s) && !s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause)) {
      for (const e of s.exportClause.elements) out.add((e.propertyName ?? e.name).text);
    }
  }
  return out;
}

export interface ImportCleanup {
  text: string;
  removed: string[];
}

export function removeNewlyUnusedImports(path: string, original: string, updated: string): ImportCleanup {
  const before = referencedNames(parseSource(path, original));
  const sourceFile = parseSource(path, updated);
  const after = referencedNames(sourceFile);
  const exported = exportedLocalNames(sourceFile);
  const becameUnused = (name: string) => (before.get(name) ?? 0) > 0 && (after.get(name) ?? 0) === 0 && !exported.has(name);

  const edits: TextEdit[] = [];
  const removed: string[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const clause = statement.importClause;
    const bindings: { name: string; node: ts.Node }[] = [];
    if (clause.name) bindings.push({ name: clause.name.text, node: clause.name });
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) bindings.push({ name: named.name.text, node: named });
    if (named && ts.isNamedImports(named)) named.elements.forEach((e) => bindings.push({ name: e.name.text, node: e }));
    if (!bindings.length) continue;

    const unused = bindings.filter((b) => becameUnused(b.name));
    if (!unused.length) continue;
    removed.push(...unused.map((b) => b.name));

    if (unused.length === bindings.length) {
      const span = lineSpan(updated, statement.getStart(sourceFile), statement.end);
      edits.push({ start: span.start, end: span.end, text: "" });
      continue;
    }
    // Partial removal: drop named specifiers with their separating comma; a
    // default or namespace binding being removed is rare enough to leave to a person.
    if (unused.some((b) => !ts.isImportSpecifier(b.node))) {
      removed.splice(removed.length - unused.length, unused.length);
      continue;
    }
    if (named && ts.isNamedImports(named)) {
      const elements = named.elements;
      const keep = elements.filter((e) => !unused.some((u) => u.node === e));
      if (!keep.length) {
        // All named specifiers go but a default/namespace binding stays: `import D, { a } from` → `import D from`.
        const start = clause.name ? clause.name.end : named.getStart(sourceFile);
        edits.push({ start, end: named.end, text: "" });
      } else {
        for (const u of unused) {
          const el = u.node as ts.ImportSpecifier;
          const i = elements.indexOf(el);
          const isLast = i === elements.length - 1;
          // Remove "el, " (or ", el" for the last element), keeping the rest of the formatting.
          const start = isLast ? elements[i - 1]!.end : el.getStart(sourceFile);
          const end = isLast ? el.end : elements[i + 1]!.getStart(sourceFile);
          edits.push({ start, end, text: "" });
        }
      }
    }
  }
  return { text: applyEdits(updated, edits), removed };
}

/** Applies non-overlapping edits (any order). Throws on overlap: a bug, never silently merged. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.end > sorted[i - 1]!.start) throw new Error("Overlapping patch edits");
  }
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}
