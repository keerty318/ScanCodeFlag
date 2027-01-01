import { lex } from "@/domain/detection/languages/lexer";
import { redactSecrets } from "@/domain/security/redact";
import type { DeclarationRecord, ImportRecord, ModuleSummary, SymbolKind, UnreachableRange, UnusedLocal } from "@/domain/code-analysis/summary";

/**
 * Python analyzer (no Python runtime needed, nothing executed). Works on the
 * lexed source (comments and string contents masked) and analyses only
 * module-level code, conservatively:
 *
 *  - imports: `import a.b as c`, `from .x import (y, z as w)`; star and
 *    `__future__` imports are ignored, and every import of a package
 *    `__init__.py` is treated as a re-export;
 *  - a name counts as used when it appears anywhere else in the module
 *    outside attribute access (`obj.name`), in a string literal (string type
 *    annotations, getattr), or in `__all__`;
 *  - module-private (`_name`) functions, classes and variables nobody in the
 *    module refers to are unused locals; public names are exports, checked
 *    across the repository by cross-file.ts;
 *  - decorated definitions are assumed registered (routes, fixtures, CLI
 *    commands) and are never reported;
 *  - statements after return/raise/break/continue at the same indentation
 *    are unreachable.
 *
 * Indented code (functions, classes, `if TYPE_CHECKING:` blocks, try/except
 * imports) is not analysed. Python findings are review-only: ScanCodeFlag
 * doesn't edit Python files automatically.
 */

const SPEC = {
  lineComments: ["#"],
  blockComments: [] as [string, string][],
  quotes: [
    { open: '"""', close: '"""', escapes: true, multiline: true },
    { open: "'''", close: "'''", escapes: true, multiline: true },
    { open: '"', close: '"', escapes: true, multiline: false },
    { open: "'", close: "'", escapes: true, multiline: false },
  ],
  stringPrefixes: /[rRbBfFuU]/,
};

const MAX_LIST = 300;
const MAX_STRINGS = 1000;
const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
const DOTTED = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/;

interface Statement {
  /** 0-based line indexes. */
  start: number;
  end: number;
  indent: number;
  /** Masked text joined across continuation lines. */
  text: string;
}

/** Logical statements: lines joined while brackets are open or a line ends with "\". */
function statements(masked: string): Statement[] {
  const lines = masked.split(/\r?\n/);
  const out: Statement[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i]!;
    if (!first.trim()) {
      i++;
      continue;
    }
    let depth = 0;
    let text = "";
    let j = i;
    for (; j < lines.length; j++) {
      const line = lines[j]!;
      text += (j > i ? " " : "") + line.trim();
      for (const ch of line) {
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
      }
      if (depth === 0 && !line.trimEnd().endsWith("\\")) break;
    }
    out.push({ start: i, end: Math.min(j, lines.length - 1), indent: first.length - first.trimStart().length, text });
    i = Math.min(j, lines.length - 1) + 1;
  }
  return out;
}

function snippetOf(source: string, startLine: number, endLine: number): string {
  return redactSecrets(source.split(/\r?\n/).slice(startLine - 1, Math.min(endLine, startLine + 40)).join("\n")).slice(0, 1500);
}

export function summarizePython(path: string, source: string): ModuleSummary {
  const { structure, strings } = lex(source, SPEC);
  const stmts = statements(structure);
  const isInit = /(^|\/)__init__\.py$/.test(path);
  const summary: ModuleSummary = {
    type: "module",
    path,
    language: "python",
    parseOk: true,
    moduleKind: "python",
    hasJsx: false,
    imports: [],
    exports: [],
    wholeModuleExport: false,
    unusedImports: [],
    unusedLocals: [],
    unreachable: [],
    fingerprints: [],
    dynamicLoading: /\b(importlib\.import_module|__import__|exec|eval)\s*\(/.test(structure),
    pathRefs: [],
    identifierStrings: [],
    head: snippetOf(source, 1, 15),
    entry: /^if\s+__name__\s*==\s*["']__main__["']\s*:/m.test(source),
    declarations: [],
  };

  // Unbalanced brackets or an unterminated triple-quoted string: don't analyse.
  const opens = (structure.match(/[([{]/g) ?? []).length;
  const closes = (structure.match(/[)\]}]/g) ?? []).length;
  if (opens !== closes || strings.some(([s, e]) => /^[rRbBfFuU]*("""|''')/.test(source.slice(s, s + 5)) && !/("""|''')$/.test(source.slice(s, e)))) {
    return { ...summary, parseOk: false, dynamicLoading: true };
  }

  // String facts: names (type annotations, getattr, __all__) and dotted module paths (settings, entry points).
  const identifierStrings = new Set<string>();
  const pathRefs = new Set<string>();
  for (const [s, e] of strings) {
    const raw = source.slice(s, e).replace(/^[rRbBfFuU]*("""|'''|"|')/, "").replace(/("""|'''|"|')$/, "");
    for (const m of raw.matchAll(IDENT)) if (identifierStrings.size < MAX_STRINGS) identifierStrings.add(m[0]);
    const target = raw.split(":")[0]!.trim();
    if (DOTTED.test(target) && pathRefs.size < MAX_STRINGS) pathRefs.add(target);
  }
  summary.identifierStrings = [...identifierStrings];
  summary.pathRefs = [...pathRefs];

  // __all__ names are public on purpose.
  const allNames = new Set<string>();
  const allMatch = /^__all__\s*[+]?=\s*[[(]/m.exec(structure);
  if (allMatch) {
    const start = allMatch.index;
    const end = structure.indexOf(allMatch[0].includes("[") ? "]" : ")", start);
    for (const [s, e] of strings) if (s > start && e <= end + 1) allNames.add(source.slice(s, e).replace(/^[rRbBfFuU]*["']+|["']+$/g, ""));
  }

  // ---- top-level statements
  const lines = structure.split(/\r?\n/);
  const bindings: { local: string; imported: string; specifier: string; line: number; endLine: number }[] = [];
  const decls: { name: string; kind: SymbolKind; start: number; end: number; decorated: boolean }[] = [];
  const top = stmts.filter((s) => s.indent === 0);
  const importSpans: [number, number][] = [];
  for (let k = 0; k < top.length; k++) {
    const st = top[k]!;
    const line = st.start + 1;
    const nextTop = top[k + 1]?.start ?? lines.length;
    let m: RegExpExecArray | null;
    if ((m = /^import\s+(.+)$/.exec(st.text))) {
      importSpans.push([st.start, st.end]);
      for (const part of m[1]!.split(",")) {
        const [mod, alias] = part.trim().split(/\s+as\s+/);
        if (!mod) continue;
        summary.imports.push({ specifier: mod.trim(), line, kind: "static", names: ["*"] });
        bindings.push({ local: (alias ?? mod.split(".")[0]!).trim(), imported: "*", specifier: mod.trim(), line, endLine: st.end + 1 });
      }
    } else if ((m = /^from\s+(\S+)\s+import\s+(.+)$/.exec(st.text))) {
      importSpans.push([st.start, st.end]);
      const spec = m[1]!;
      const names = m[2]!.replace(/[()\\]/g, " ").split(",").map((p) => p.trim()).filter(Boolean);
      const record: ImportRecord = { specifier: spec, line, kind: "static", names: [] };
      for (const p of names) {
        const [name, alias] = p.split(/\s+as\s+/);
        if (!name) continue;
        record.names.push(name.trim());
        if (name.trim() === "*" || spec === "__future__") continue;
        bindings.push({ local: (alias ?? name).trim(), imported: name.trim(), specifier: spec, line, endLine: st.end + 1 });
      }
      summary.imports.push(record);
    } else if ((m = /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/.exec(st.text))) {
      // Block ends before the next top-level statement; decorators directly above belong to it.
      let decorated = false;
      for (let p = k - 1; p >= 0 && top[p]!.text.startsWith("@"); p--) decorated = true;
      decls.push({ name: m[2]!, kind: m[1] === "class" ? "class" : "function", start: st.start, end: Math.max(st.start, nextTop - 1), decorated });
    } else if ((m = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(st.text))) {
      if (!decls.some((d) => d.name === m![1] && d.kind === "variable")) decls.push({ name: m[1]!, kind: "variable", start: st.start, end: st.end, decorated: false });
    }
  }
  // Trim trailing blank lines from block ends.
  for (const d of decls) while (d.end > d.start && !lines[d.end]!.trim()) d.end--;

  // ---- references: identifiers outside import statements and attribute access
  const counts = new Map<string, number>();
  lines.forEach((text, idx) => {
    if (importSpans.some(([s, e]) => idx >= s && idx <= e)) return;
    for (const m of text.matchAll(IDENT)) {
      if (m.index! > 0 && text[m.index! - 1] === ".") continue;
      counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
    }
  });
  const declarationCount = new Map<string, number>();
  for (const d of decls) declarationCount.set(d.name, (declarationCount.get(d.name) ?? 0) + 1);
  const refs = (name: string) => (counts.get(name) ?? 0) - (declarationCount.get(name) ?? 0);
  const used = (name: string) => refs(name) > 0 || allNames.has(name) || identifierStrings.has(name);

  if (!isInit) {
    for (const b of bindings) {
      if (used(b.local)) continue;
      summary.unusedImports.push({ local: b.local, imported: b.imported, specifier: b.specifier, startLine: b.line, endLine: b.endLine, typeOnly: false, snippet: snippetOf(source, b.line, b.endLine) });
    }
  }

  const seen = new Set<string>();
  for (const d of decls) {
    if (seen.has(d.name) || d.name.startsWith("__")) continue;
    seen.add(d.name);
    const startLine = d.start + 1;
    const endLine = d.end + 1;
    const snippet = snippetOf(source, startLine, endLine);
    const isPrivate = d.name.startsWith("_");
    const record: DeclarationRecord = { name: d.name, kind: d.kind, startLine, endLine, exported: !isPrivate, localRefs: Math.max(0, refs(d.name)) };
    if (summary.declarations!.length < MAX_LIST) summary.declarations!.push(record);
    if (d.decorated) continue; // registered by a decorator: never reported
    if (!isPrivate) {
      if (summary.exports.length < MAX_LIST) summary.exports.push({ name: d.name, kind: d.kind, startLine, endLine, referencedLocally: used(d.name), removable: false, inline: true, snippet });
    } else if (!used(d.name) && summary.unusedLocals.length < MAX_LIST) {
      summary.unusedLocals.push({ name: d.name, kind: d.kind, startLine, endLine, removable: false, reason: "automatic Python cleanup isn't supported", snippet } satisfies UnusedLocal);
    }
  }

  // ---- unreachable statements after return/raise/break/continue in the same block
  for (let k = 0; k < stmts.length - 1; k++) {
    const st = stmts[k]!;
    if (!/^(return|raise|break|continue)\b/.test(st.text)) continue;
    const next = stmts[k + 1]!;
    if (next.indent !== st.indent || /^(else|elif|except|finally|case)\b/.test(next.text)) continue;
    let last = next;
    for (let q = k + 2; q < stmts.length && stmts[q]!.indent >= st.indent; q++) last = stmts[q]!;
    const range: UnreachableRange = {
      kind: "after_exit",
      startLine: next.start + 1,
      endLine: last.end + 1,
      removable: false,
      detail: `follows a ${st.text.split(/\s/)[0]} statement`,
      snippet: snippetOf(source, next.start + 1, last.end + 1),
    };
    if (summary.unreachable.length < MAX_LIST) summary.unreachable.push(range);
  }
  // Decorated definitions (routes, tasks, fixtures, CLI commands) are registered by their framework.
  const decorated = [...new Set(decls.filter((d) => d.decorated).map((d) => d.name))];
  if (decorated.length) summary.decorated = decorated.slice(0, MAX_LIST);
  return summary;
}

/** Python module path → dotted name ("pkg/sub/mod.py" → "pkg.sub.mod", "pkg/__init__.py" → "pkg"). */
export function pythonModuleName(path: string): string {
  return path.replace(/\.py$/i, "").replace(/\/__init__$/, "").replace(/\//g, ".");
}

/** Resolves an import to a repository file, "external" (a package) or "unresolved" (looked local, not found). */
export function resolvePythonImport(from: string, specifier: string, files: ReadonlySet<string>): string | "external" | "unresolved" {
  const probe = (base: string) => [`${base}.py`, `${base}/__init__.py`].find((c) => files.has(c.replace(/^\/+/, ""))) ?? null;
  if (specifier.startsWith(".")) {
    const dots = specifier.match(/^\.+/)![0].length;
    const rest = specifier.slice(dots);
    const parts = from.split("/").slice(0, -1);
    for (let i = 1; i < dots; i++) parts.pop();
    const base = [...parts, ...(rest ? rest.split(".") : [])].join("/");
    return (rest ? probe(base) : files.has(`${base ? `${base}/` : ""}__init__.py`) ? `${base ? `${base}/` : ""}__init__.py` : null) ?? "unresolved";
  }
  const relative = specifier.replace(/\./g, "/");
  const fromDir = from.split("/").slice(0, -1).join("/");
  for (const root of ["", "src/", "lib/", "app/", "backend/", fromDir ? `${fromDir}/` : ""]) {
    const hit = probe(`${root}${relative}`);
    if (hit) return hit.replace(/^\/+/, "");
  }
  const top = specifier.split(".")[0]!;
  const local = [...files].some((f) => f === `${top}.py` || f.startsWith(`${top}/`) || f.startsWith(`src/${top}/`) || f === `src/${top}.py`);
  return local ? "unresolved" : "external";
}
