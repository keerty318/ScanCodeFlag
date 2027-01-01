import { summarizeModule } from "@/domain/code-analysis/summary";
import type { CleanupAction } from "@/domain/code-analysis/cross-file";
import { applyEdits } from "@/domain/patches/imports";
import { lineSpan, newlineOf } from "@/domain/patches/text";
import { parseSource, syntaxErrors, ts } from "@/domain/patches/typescript-ast";
import type { TextEdit } from "@/domain/patches/types";

/**
 * Turns accepted code findings into precise edits of one file's text at the
 * scanned commit. Every target is located again in the current text and
 * re-verified (still unused, still removable); if anything doesn't match, the
 * finding is refused and nothing in that file changes. Only the target's own
 * lines (plus a directly attached doc comment) are removed; everything else
 * stays byte-for-byte identical.
 */

export interface EditTarget {
  findingId: string;
  action: CleanupAction;
  symbol: string | null;
  startLine: number;
  endLine: number;
}

export interface AppliedDeletion {
  findingId: string;
  /** 1-based, in the original file. */
  startLine: number;
  endLine: number;
  description: string;
}

export interface FileEditResult {
  status: "changed" | "refused";
  updated: string;
  deletions: AppliedDeletion[];
  problems: { findingId: string; code: string; message: string }[];
  /** Names that become unused because of these deletions (reported, never removed). */
  followUps: string[];
}

const lineOf = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

/** Line-aligned span for a node, including a JSDoc/line comment block directly above it. */
function removalSpan(text: string, sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  let start = node.getStart(sf);
  const comments = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    const between = text.slice(c.end, start);
    if ((between.match(/\n/g) ?? []).length > 1) break; // a blank line separates it: not attached
    start = c.pos;
  }
  const span = lineSpan(text, start, node.getEnd());
  if (!span.whole) return { start: node.getStart(sf), end: node.getEnd() };
  // Don't leave two blank lines behind.
  let end = span.end;
  const prevBlank = span.start === 0 || /\n[ \t]*\r?\n$/.test(text.slice(0, span.start));
  const next = /^[ \t]*\r?\n/.exec(text.slice(end));
  if (prevBlank && next) end += next[0].length;
  return { start: span.start, end };
}

function importEdit(text: string, sf: ts.SourceFile, decl: ts.ImportDeclaration, remove: Set<string>): { edit: TextEdit; removed: string[] } | null {
  const clause = decl.importClause;
  if (!clause) return null;
  const bindings: { local: string; text: string; kind: "default" | "namespace" | "named" }[] = [];
  if (clause.name) bindings.push({ local: clause.name.text, text: clause.name.getText(sf), kind: "default" });
  const nb = clause.namedBindings;
  if (nb && ts.isNamespaceImport(nb)) bindings.push({ local: nb.name.text, text: nb.getText(sf), kind: "namespace" });
  else if (nb) for (const el of nb.elements) bindings.push({ local: el.name.text, text: el.getText(sf), kind: "named" });
  const removed = bindings.filter((b) => remove.has(b.local)).map((b) => b.local);
  if (!removed.length) return null;
  const kept = bindings.filter((b) => !remove.has(b.local));
  if (!kept.length) return { edit: { ...removalSpan(text, sf, decl), text: "" }, removed };
  // Rewrite just this statement, keeping each kept binding's original text.
  const def = kept.find((b) => b.kind === "default");
  const ns = kept.find((b) => b.kind === "namespace");
  const named = kept.filter((b) => b.kind === "named");
  const parts = [def?.text, ns?.text, named.length ? `{ ${named.map((b) => b.text).join(", ")} }` : null].filter(Boolean);
  const semicolon = decl.getText(sf).trimEnd().endsWith(";") ? ";" : "";
  const replacement = `import ${clause.isTypeOnly ? "type " : ""}${parts.join(", ")} from ${decl.moduleSpecifier.getText(sf)}${decl.attributes ? ` ${decl.attributes.getText(sf)}` : ""}${semicolon}`;
  return { edit: { start: decl.getStart(sf), end: decl.getEnd(), text: replacement }, removed };
}

function topLevelDeclaration(sf: ts.SourceFile, name: string): ts.Statement | null {
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) return st;
    if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
      const d = st.declarationList.declarations[0]!;
      if (ts.isIdentifier(d.name) && d.name.text === name) return st;
    }
  }
  return null;
}

/** Statements in [startLine, endLine] that are unreachable, as one span. */
function unreachableSpan(text: string, sf: ts.SourceFile, startLine: number, endLine: number): { start: number; end: number } | null {
  let found: { start: number; end: number } | null = null;
  const visit = (n: ts.Node) => {
    if (found) return;
    const lists = ts.isBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n) ? [n.statements] : [];
    for (const list of lists) {
      const idx = list.findIndex((s) => ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isBreakStatement(s) || ts.isContinueStatement(s));
      if (idx >= 0 && idx < list.length - 1) {
        const rest = list.slice(idx + 1);
        if (lineOf(sf, rest[0]!.getStart(sf)) === startLine && lineOf(sf, rest[rest.length - 1]!.getEnd()) === endLine) {
          const first = removalSpan(text, sf, rest[0]!);
          const last = removalSpan(text, sf, rest[rest.length - 1]!);
          found = { start: first.start, end: last.end };
          return;
        }
      }
    }
    if (ts.isIfStatement(n) && n.expression.kind === ts.SyntaxKind.FalseKeyword && !n.elseStatement && lineOf(sf, n.getStart(sf)) === startLine) {
      found = removalSpan(text, sf, n);
      return;
    }
    n.forEachChild(visit);
  };
  sf.forEachChild(visit);
  return found;
}

/** Applies every target in one file, or refuses the whole file. */
export function applyCodeEdits(path: string, text: string, targets: readonly EditTarget[]): FileEditResult {
  const refuse = (findingId: string, code: string, message: string): FileEditResult => ({ status: "refused", updated: text, deletions: [], problems: [{ findingId, code, message }], followUps: [] });
  if (syntaxErrors(path, text).length) return refuse(targets[0]?.findingId ?? "", "PARSE_ERROR", `${path} doesn't parse cleanly, so it isn't changed.`);
  const sf = parseSource(path, text);
  const before = summarizeModule(path, text);
  const edits: TextEdit[] = [];
  const deletions: AppliedDeletion[] = [];

  // Imports: group by declaration so several removals from one statement become one edit.
  const importTargets = targets.filter((t) => t.action === "remove_import");
  const stillUnused = new Set(before.unusedImports.map((u) => u.local));
  for (const t of importTargets) {
    if (!t.symbol || !stillUnused.has(t.symbol)) return refuse(t.findingId, "TARGET_CHANGED", `The import "${t.symbol}" in ${path} is no longer unused or no longer exists.`);
  }
  const byDecl = new Map<ts.ImportDeclaration, EditTarget[]>();
  for (const t of importTargets) {
    const decl = sf.statements.find(
      (s): s is ts.ImportDeclaration =>
        ts.isImportDeclaration(s) &&
        !!s.importClause &&
        (s.importClause.name?.text === t.symbol ||
          (!!s.importClause.namedBindings &&
            (ts.isNamespaceImport(s.importClause.namedBindings) ? s.importClause.namedBindings.name.text === t.symbol : s.importClause.namedBindings.elements.some((e) => e.name.text === t.symbol)))),
    );
    if (!decl) return refuse(t.findingId, "TARGET_NOT_FOUND", `The import "${t.symbol}" wasn't found in ${path}.`);
    byDecl.set(decl, [...(byDecl.get(decl) ?? []), t]);
  }
  for (const [decl, ts_] of byDecl) {
    const result = importEdit(text, sf, decl, new Set(ts_.map((t) => t.symbol!)));
    if (!result) return refuse(ts_[0]!.findingId, "TARGET_NOT_FOUND", `The import in ${path} couldn't be edited.`);
    edits.push(result.edit);
    const start = lineOf(sf, decl.getStart(sf));
    const end = lineOf(sf, decl.getEnd());
    for (const t of ts_) deletions.push({ findingId: t.findingId, startLine: start, endLine: end, description: `Remove the unused import "${t.symbol}" (line ${start}).` });
  }

  // Declarations.
  const unusedLocals = new Map(before.unusedLocals.map((l) => [l.name, l]));
  const exports = new Map(before.exports.map((e) => [e.name, e]));
  for (const t of targets.filter((x) => x.action === "remove_declaration")) {
    const name = t.symbol ?? "";
    const local = unusedLocals.get(name);
    const exported = exports.get(name);
    const ok = (local && local.removable) || (exported && exported.inline && exported.removable && !exported.referencedLocally);
    if (!ok) return refuse(t.findingId, "TARGET_CHANGED", `"${name}" in ${path} is no longer an unused, removable declaration.`);
    const node = topLevelDeclaration(sf, name);
    if (!node) return refuse(t.findingId, "TARGET_NOT_FOUND", `The declaration "${name}" wasn't found in ${path}.`);
    const span = removalSpan(text, sf, node);
    edits.push({ ...span, text: "" });
    const start = lineOf(sf, node.getStart(sf));
    const end = lineOf(sf, node.getEnd());
    deletions.push({ findingId: t.findingId, startLine: start, endLine: end, description: `Delete the unused ${exported ? "exported " : ""}declaration "${name}" (lines ${start}–${end}).` });
  }

  // Unreachable code.
  for (const t of targets.filter((x) => x.action === "remove_unreachable")) {
    const match = before.unreachable.find((u) => u.startLine === t.startLine && u.endLine === t.endLine && u.removable);
    const span = match ? unreachableSpan(text, sf, t.startLine, t.endLine) : null;
    if (!span) return refuse(t.findingId, "TARGET_CHANGED", `The unreachable code at ${path}:${t.startLine} is no longer there.`);
    edits.push({ ...span, text: "" });
    deletions.push({ findingId: t.findingId, startLine: t.startLine, endLine: t.endLine, description: `Delete code that can never run (lines ${t.startLine}–${t.endLine}).` });
  }

  for (const t of targets) {
    if (!["remove_import", "remove_declaration", "remove_unreachable"].includes(t.action)) {
      return refuse(t.findingId, "UNSUPPORTED_ACTION", `"${t.action}" isn't an in-file edit.`);
    }
  }

  let updated: string;
  try {
    updated = applyEdits(text, edits);
  } catch {
    return refuse(targets[0]?.findingId ?? "", "OVERLAPPING_EDITS", `Some of the selected changes in ${path} overlap; propose them separately.`);
  }
  if (updated.length && !updated.endsWith(newlineOf(text)) && text.endsWith(newlineOf(text))) updated += newlineOf(text);
  const errors = syntaxErrors(path, updated);
  if (errors.length) return refuse(targets[0]?.findingId ?? "", "RESULT_DOESNT_PARSE", `The cleaned ${path} wouldn't parse (${errors[0]!.message}); nothing is changed.`);

  // Report (never remove) imports/declarations that only the deleted code used.
  const after = summarizeModule(path, updated);
  const wasUnused = new Set([...before.unusedImports.map((u) => u.local), ...before.unusedLocals.map((l) => l.name)]);
  const followUps = [...after.unusedImports.map((u) => u.local), ...after.unusedLocals.map((l) => l.name)].filter((n) => !wasUnused.has(n));
  return { status: "changed", updated, deletions: deletions.sort((a, b) => a.startLine - b.startLine), problems: [], followUps };
}
