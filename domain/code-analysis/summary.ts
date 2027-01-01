import { referencedNames } from "@/domain/patches/imports";
import { redactSecrets } from "@/domain/security/redact";
import { isDeclarationFile, parseSource, scriptKindFor, syntaxErrors, ts } from "@/domain/patches/typescript-ast";
import { innerUnusedDeclarations, type InnerUnused } from "@/domain/code-analysis/compiler-unused";
import type { CssSummary, HtmlSummary } from "@/domain/code-analysis/web";

/**
 * Per-file facts for unused-code analysis, computed with the TypeScript
 * compiler's parser (JavaScript and TypeScript, incl. JSX). Nothing is
 * executed. Summaries are small and are persisted between scan stages, so the
 * cross-file pass (cross-file.ts) never needs the file contents again.
 *
 * Within a file, a name counts as referenced when an identifier with the
 * same text is used anywhere other than its own declaration (property names
 * like `console.log` don't count). Shadowed names in inner scopes still
 * count, which only ever hides candidates: it never makes used code look unused.
 */

export const CODE_ANALYSIS_VERSION = "code-analysis-v2";

export type SymbolKind = "function" | "class" | "variable" | "type" | "interface" | "enum" | "default";

export type ImportKind = "static" | "type" | "side_effect" | "export_from" | "export_all" | "dynamic" | "require";

export interface ImportRecord {
  specifier: string;
  line: number;
  kind: ImportKind;
  /** Imported names ("default", or "*" for namespace / whole-module use). */
  names: string[];
}

export interface ExportRecord {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  /** Used elsewhere in its own file. */
  referencedLocally: boolean;
  /** The declaration can be deleted without changing behaviour of the rest of the file. */
  removable: boolean;
  /** Declared with `export` on the declaration itself (vs. `export { x }` lists). */
  inline: boolean;
  snippet: string;
}

export interface UnusedImport {
  local: string;
  imported: string;
  specifier: string;
  startLine: number;
  endLine: number;
  typeOnly: boolean;
  snippet: string;
}

export interface UnusedLocal {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  removable: boolean;
  /** Why it isn't removable automatically. */
  reason: string | null;
  snippet: string;
  /** "global": a top-level declaration of a classic script (shared global scope); unused only if no file on the pages uses it. */
  scope?: "module" | "global";
}

export interface UnreachableRange {
  kind: "after_exit" | "constant_condition";
  startLine: number;
  endLine: number;
  removable: boolean;
  detail: string;
  snippet: string;
}

export interface FunctionFingerprint {
  name: string;
  hash: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  snippet: string;
}

export type AnalyzedLanguage = "javascript" | "typescript" | "python";

/** Every top-level declaration, used or not (referenced items in the report). */
export interface DeclarationRecord {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
  /** References inside the file (outside the declaration itself). */
  localRefs: number;
}

export interface ModuleSummary {
  type: "module";
  path: string;
  /** Absent on summaries stored before Python support: JavaScript/TypeScript. */
  language?: AnalyzedLanguage;
  parseOk: boolean;
  /** "script" files share one global scope (e.g. loaded by <script> tags): locals aren't analysed. */
  moduleKind: "esm" | "commonjs" | "script" | "python";
  /** Run directly (Python `if __name__ == "__main__"`): an entry point. */
  entry?: boolean;
  declarations?: DeclarationRecord[];
  hasJsx: boolean;
  imports: ImportRecord[];
  exports: ExportRecord[];
  /** `export =` / `module.exports = ...`: the whole file is the export. */
  wholeModuleExport: boolean;
  unusedImports: UnusedImport[];
  unusedLocals: UnusedLocal[];
  unreachable: UnreachableRange[];
  fingerprints: FunctionFingerprint[];
  /** import()/require() with a computed argument, eval, new Function: code can be loaded by name. */
  dynamicLoading: boolean;
  /** String literals that look like file references (./x, x.js). */
  pathRefs: string[];
  /** Identifier-shaped string literals ("formatPrice"): possible dynamic access by name. */
  identifierStrings: string[];
  /** First lines of the file (redacted), shown for whole-file findings. */
  head: string;
  /** Names this file uses (beyond its own top-level declarations): how classic scripts reach each other's globals. */
  usedNames?: string[];
  /** window[name] / globalThis[name] / top-level this[name]: globals can be read by a computed name. */
  dynamicGlobalAccess?: boolean;
  /** Unused declarations inside functions (TypeScript compiler, noUnusedLocals). */
  innerUnused?: InnerUnused[];
  /** Top-level declarations with decorators: frameworks may register them by reflection or dependency injection. */
  decorated?: string[];
  /** Glob strings such as a TypeORM entities pattern ending in *.entity.ts: frameworks may load every matching file. */
  globRefs?: string[];
  /** More imports than MAX_IMPORTS: some weren't recorded, so files and exports can't be proven unused. */
  importsTruncated?: boolean;
}

/** Non-code text files (JSON, YAML, HTML, .env...): only their references to code. */
export interface TextSummary {
  type: "text";
  path: string;
  pathRefs: string[];
  identifierStrings: string[];
  /** Glob strings in configuration (e.g. an entities pattern ending in *.entity.ts): matching files may be loaded by a tool. */
  globRefs?: string[];
  /** tsconfig/jsconfig path aliases. */
  aliases?: { baseUrl: string; paths: Record<string, string[]> };
  /** package.json facts. */
  packageJson?: { isLibrary: boolean; entries: string[] };
}

export type FileSummary = ModuleSummary | TextSummary | HtmlSummary | CssSummary;

const MAX_LIST = 300;
const MAX_SNIPPET = 1500;

/** The given lines (1-based, inclusive), credential-like values masked, at most MAX_SNIPPET chars. */
export function snippetOf(text: string, startLine: number, endLine: number): string {
  const lines = text.split(/\r?\n/).slice(startLine - 1, Math.min(endLine, startLine + 40));
  return redactSecrets(lines.join("\n")).slice(0, MAX_SNIPPET);
}

const MAX_STRINGS = 1000;
const MAX_USED_NAMES = 3000;
/** Globals that can be read by name: window[x], globalThis[x], self[x], this[x] at top level. */
const GLOBAL_OBJECTS = new Set(["window", "globalThis", "self", "top", "parent", "frames"]);

/** Whether an element access reads a global by a computed name (window[name], this[name] at top level). */
export function isDynamicGlobalAccess(n: ts.ElementAccessExpression): boolean {
  if (ts.isStringLiteralLike(n.argumentExpression) || ts.isNumericLiteral(n.argumentExpression)) return false;
  const target = n.expression;
  if (ts.isIdentifier(target) && GLOBAL_OBJECTS.has(target.text)) return true;
  if (target.kind === ts.SyntaxKind.ThisKeyword) {
    let p: ts.Node | undefined = n.parent;
    while (p && !ts.isSourceFile(p)) {
      if (ts.isFunctionLike(p) || ts.isClassLike(p)) return false;
      p = p.parent;
    }
    return true;
  }
  return false;
}

/** JavaScript/TypeScript files handled by this analyzer (see analyzers.ts for every language). */
export function isJavaScriptLike(path: string): boolean {
  return scriptKindFor(path) !== null && !isDeclarationFile(path);
}

/** Any file a language analyzer handles (JavaScript, TypeScript, Python). */
export function isCodeAnalysisFile(path: string): boolean {
  return isJavaScriptLike(path) || /\.py$/i.test(path);
}

const PATH_REF = /(?:^|[\s"'`=(,:[])((?:\.{1,2}\/|\/)?(?:[\w@.$-]+\/)*[\w@.$-]+\.(?:[cm]?[jt]sx?|json))(?=$|[\s"'`),;:?#\]])/g;
const RELATIVE_REF = /^\.{1,2}\//;
/** A file glob: path characters with at least one "*" and a path separator or an extension (e.g. "*.entity.js"). */
const GLOB_REF = /^(?=\S*\*)(?=.*[/.])[\w@.$/*{},!-]{2,200}$/;
export const isGlobRef = (text: string) => GLOB_REF.test(text) && !/^[*./]+$/.test(text);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function lineOf(sf: ts.SourceFile, pos: number) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/**
 * Imports get their own, much higher cap: a dropped import would make used
 * code look unused. If even this is exceeded the summary says so, and the
 * cross-file pass treats it as a repository-wide doubt.
 */
export const MAX_IMPORTS = 2000;
function pushImport(summary: { imports: ImportRecord[]; importsTruncated?: boolean }, record: ImportRecord) {
  if (summary.imports.length < MAX_IMPORTS) summary.imports.push(record);
  else summary.importsTruncated = true;
}

function push<T>(list: T[], item: T, max = MAX_LIST) {
  if (list.length < max) list.push(item);
}

/** FNV-1a 32-bit, hex: stable fingerprint for duplicate detection (not security). */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0") + text.length.toString(16);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function hasDecorators(node: ts.Node): boolean {
  return ts.canHaveDecorators(node) && (ts.getDecorators(node) ?? []).length > 0;
}

/** Expressions whose evaluation has no side effects (so their declaration can be deleted). */
export function isPureExpression(node: ts.Expression | undefined): boolean {
  if (!node) return true;
  if (
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isRegularExpressionLiteral(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isIdentifier(node)
  ) {
    return true;
  }
  switch (node.kind) {
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return true;
  }
  if (ts.isClassExpression(node)) return !hasDecorators(node);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
    return isPureExpression(node.expression);
  }
  if (ts.isPrefixUnaryExpression(node)) return isPureExpression(node.operand);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every((e) => !ts.isSpreadElement(e) && isPureExpression(e));
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((p) => {
      if (ts.isPropertyAssignment(p)) return !ts.isComputedPropertyName(p.name) && isPureExpression(p.initializer);
      if (ts.isShorthandPropertyAssignment(p)) return true;
      if (ts.isMethodDeclaration(p)) return !ts.isComputedPropertyName(p.name);
      return false;
    });
  }
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((s) => isPureExpression(s.expression));
  return false;
}

interface Declared {
  name: string;
  kind: SymbolKind;
  node: ts.Statement;
  exported: boolean;
  removable: boolean;
  reason: string | null;
  decorated?: boolean;
}

/** Top-level declarations (and whether deleting them can't change behaviour). */
function topLevelDeclarations(sf: ts.SourceFile): Declared[] {
  const out: Declared[] = [];
  for (const st of sf.statements) {
    const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(st, ts.SyntaxKind.DefaultKeyword);
    if (hasModifier(st, ts.SyntaxKind.DeclareKeyword)) continue;
    if (ts.isFunctionDeclaration(st) && st.name) {
      out.push({ name: st.name.text, kind: isDefault ? "default" : "function", node: st, exported, removable: !!st.body, reason: st.body ? null : "overload signature" });
    } else if (ts.isClassDeclaration(st) && st.name) {
      const decorated = hasDecorators(st) || st.members.some(hasDecorators);
      out.push({ name: st.name.text, kind: isDefault ? "default" : "class", node: st, exported, removable: !decorated, reason: decorated ? "decorators may register the class" : null, decorated });
    } else if (ts.isInterfaceDeclaration(st)) {
      out.push({ name: st.name.text, kind: "interface", node: st, exported, removable: true, reason: null });
    } else if (ts.isTypeAliasDeclaration(st)) {
      out.push({ name: st.name.text, kind: "type", node: st, exported, removable: true, reason: null });
    } else if (ts.isEnumDeclaration(st)) {
      out.push({ name: st.name.text, kind: "enum", node: st, exported, removable: true, reason: null });
    } else if (ts.isVariableStatement(st)) {
      const decls = st.declarationList.declarations;
      for (const d of decls) {
        if (!ts.isIdentifier(d.name)) continue;
        const single = decls.length === 1;
        const pure = isPureExpression(d.initializer);
        out.push({
          name: d.name.text,
          kind: "variable",
          node: st,
          exported,
          removable: single && pure,
          reason: !single ? "declared together with other variables" : pure ? null : "its initializer may have side effects",
        });
      }
    }
  }
  return out;
}

function moduleKindOf(sf: ts.SourceFile, path: string): ModuleSummary["moduleKind"] {
  let esm = /\.(mjs|mts)$/i.test(path);
  let cjs = /\.(cjs|cts)$/i.test(path);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isExportAssignment(st) || hasModifier(st, ts.SyntaxKind.ExportKeyword) || ts.isImportEqualsDeclaration(st)) esm = true;
  }
  const visit = (n: ts.Node) => {
    if (cjs) return;
    if (ts.isIdentifier(n) && (n.text === "require" || n.text === "module" || n.text === "exports") && !ts.isPropertyAccessExpression(n.parent)) cjs = true;
    else n.forEachChild(visit);
  };
  if (!esm) visit(sf);
  return esm ? "esm" : cjs ? "commonjs" : "script";
}

function lineSpanNoSnippet(sf: ts.SourceFile, node: ts.Node) {
  return { startLine: lineOf(sf, node.getStart(sf)), endLine: lineOf(sf, node.getEnd()) };
}

function lineSpan(sf: ts.SourceFile, node: ts.Node) {
  const startLine = lineOf(sf, node.getStart(sf));
  const endLine = lineOf(sf, node.getEnd());
  return { startLine, endLine, snippet: snippetOf(sf.text, startLine, endLine) };
}

/** Statements after return/throw/break/continue, and `if (false) { ... }` blocks. */
function unreachableRanges(sf: ts.SourceFile): UnreachableRange[] {
  const out: UnreachableRange[] = [];
  const inspectList = (statements: readonly ts.Statement[]) => {
    for (let i = 0; i < statements.length - 1; i++) {
      const st = statements[i]!;
      if (ts.isReturnStatement(st) || ts.isThrowStatement(st) || ts.isBreakStatement(st) || ts.isContinueStatement(st)) {
        const rest = statements.slice(i + 1);
        // Hoisted declarations stay meaningful after an exit.
        const hoisted = rest.some((s) => ts.isFunctionDeclaration(s) || (ts.isVariableStatement(s) && !(s.declarationList.flags & ts.NodeFlags.BlockScoped)));
        const first = rest[0]!;
        const last = rest[rest.length - 1]!;
        const startLine = lineOf(sf, first.getStart(sf));
        const endLine = lineOf(sf, last.getEnd());
        push(out, {
          kind: "after_exit",
          startLine,
          endLine,
          snippet: snippetOf(sf.text, startLine, endLine),
          removable: !hoisted,
          detail: hoisted ? "contains hoisted declarations" : `follows a ${ts.SyntaxKind[st.kind].replace("Statement", "").toLowerCase()} statement`,
        });
        break;
      }
    }
  };
  const visit = (n: ts.Node) => {
    if (ts.isBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) inspectList(n.statements);
    if (ts.isIfStatement(n) && n.expression.kind === ts.SyntaxKind.FalseKeyword) {
      push(out, {
        kind: "constant_condition",
        ...lineSpan(sf, n),
        removable: !n.elseStatement,
        detail: n.elseStatement ? "if (false) with an else branch" : "if (false) block never runs",
      });
    }
    n.forEachChild(visit);
  };
  sf.forEachChild(visit);
  return out;
}

function stringFacts(text: string) {
  const pathRefs = new Set<string>();
  for (const m of text.matchAll(PATH_REF)) if (pathRefs.size < MAX_STRINGS) pathRefs.add(m[1]!);
  return pathRefs;
}

/** Summary of a JavaScript/TypeScript file. */
export function summarizeModule(path: string, text: string): ModuleSummary {
  const base: ModuleSummary = {
    type: "module",
    path,
    parseOk: false,
    moduleKind: "script",
    hasJsx: false,
    imports: [],
    exports: [],
    wholeModuleExport: false,
    unusedImports: [],
    unusedLocals: [],
    unreachable: [],
    fingerprints: [],
    dynamicLoading: false,
    pathRefs: [],
    identifierStrings: [],
    head: snippetOf(text, 1, 15),
  };
  if (syntaxErrors(path, text).length) {
    // Unparseable files are never analysed for removal, but their references still count.
    return { ...base, pathRefs: [...stringFacts(text)].slice(0, MAX_STRINGS), dynamicLoading: true };
  }
  const sf = parseSource(path, text);
  const summary: ModuleSummary = { ...base, parseOk: true, moduleKind: moduleKindOf(sf, path) };
  summary.language = /\.(tsx?|mts|cts)$/i.test(path) ? "typescript" : "javascript";

  // ---- identifier counts and string facts
  const counts = referencedNames(sf);
  const strings = new Set<string>();
  const pathRefs = new Set<string>();
  const globRefs = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) summary.hasJsx = true;
    if (ts.isStringLiteralLike(n)) {
      if (IDENTIFIER.test(n.text) && strings.size < MAX_STRINGS) strings.add(n.text);
      if ((RELATIVE_REF.test(n.text) || /\.[cm]?[jt]sx?$/.test(n.text)) && pathRefs.size < MAX_STRINGS) pathRefs.add(n.text);
      if (isGlobRef(n.text) && globRefs.size < MAX_STRINGS) globRefs.add(n.text);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg = n.arguments[0];
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (isImport || isRequire) {
        if (arg && ts.isStringLiteralLike(arg)) {
          pushImport(summary, { specifier: arg.text, line: lineOf(sf, n.getStart(sf)), kind: isImport ? "dynamic" : "require", names: ["*"] });
        } else {
          summary.dynamicLoading = true;
        }
      }
      if (ts.isIdentifier(callee) && callee.text === "eval") summary.dynamicLoading = true;
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Function") summary.dynamicLoading = true;
    // setTimeout("doThing()") evaluates a string as code.
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === "setTimeout" || n.expression.text === "setInterval") && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) summary.dynamicLoading = true;
    if (ts.isElementAccessExpression(n) && isDynamicGlobalAccess(n)) dynamicGlobal = true;
    n.forEachChild(visit);
  };
  let dynamicGlobal = false;
  visit(sf);
  summary.identifierStrings = [...strings];
  summary.pathRefs = [...pathRefs];
  if (globRefs.size) summary.globRefs = [...globRefs];
  const refs = (name: string, declarations: number) => (counts.get(name) ?? 0) - declarations;
  summary.dynamicGlobalAccess = dynamicGlobal;

  // ---- imports and re-exports
  const importLocals: { local: string; imported: string; specifier: string; decl: ts.ImportDeclaration; typeOnly: boolean }[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const specifier = st.moduleSpecifier.text;
      const clause = st.importClause;
      const line = lineOf(sf, st.getStart(sf));
      if (!clause) {
        pushImport(summary, { specifier, line, kind: "side_effect", names: ["*"] });
        continue;
      }
      const typeOnly = clause.isTypeOnly;
      const names: string[] = [];
      if (clause.name) {
        names.push("default");
        importLocals.push({ local: clause.name.text, imported: "default", specifier, decl: st, typeOnly });
      }
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        names.push("*");
        importLocals.push({ local: nb.name.text, imported: "*", specifier, decl: st, typeOnly });
      } else if (nb) {
        for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text;
          names.push(imported);
          importLocals.push({ local: el.name.text, imported, specifier, decl: st, typeOnly: typeOnly || el.isTypeOnly });
        }
      }
      pushImport(summary, { specifier, line, kind: typeOnly ? "type" : "static", names });
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const specifier = st.moduleSpecifier.text;
      const line = lineOf(sf, st.getStart(sf));
      if (!st.exportClause) pushImport(summary, { specifier, line, kind: "export_all", names: ["*"] });
      else if (ts.isNamespaceExport(st.exportClause)) pushImport(summary, { specifier, line, kind: "export_from", names: ["*"] });
      else {
        pushImport(summary, { specifier, line, kind: "export_from", names: st.exportClause.elements.map((e) => (e.propertyName ?? e.name).text) });
        for (const e of st.exportClause.elements) {
          push(summary.exports, { name: e.name.text, kind: "variable", ...lineSpan(sf, e), referencedLocally: false, removable: false, inline: false });
        }
      }
    } else if (ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference) && ts.isStringLiteral(st.moduleReference.expression)) {
      pushImport(summary, { specifier: st.moduleReference.expression.text, line: lineOf(sf, st.getStart(sf)), kind: "require", names: ["*"] });
    }
  }

  // JSX in classic runtime needs React (or a pragma) in scope even with no textual reference.
  const jsxImplicit = new Set(summary.hasJsx ? ["React", "h", "Fragment", "jsx", "preact"] : []);
  for (const imp of importLocals) {
    // Import bindings aren't counted by referencedNames, so any count is a use.
    if (refs(imp.local, 0) > 0 || jsxImplicit.has(imp.local)) continue;
    push(summary.unusedImports, { local: imp.local, imported: imp.imported, specifier: imp.specifier, ...lineSpan(sf, imp.decl), typeOnly: imp.typeOnly });
  }

  // ---- declarations: exports and unused locals
  const declared = topLevelDeclarations(sf);
  const declarationCount = new Map<string, number>();
  for (const d of declared) declarationCount.set(d.name, (declarationCount.get(d.name) ?? 0) + 1);
  const listedExports = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) {
        const local = (e.propertyName ?? e.name).text;
        listedExports.add(local);
        const d = declared.find((x) => x.name === local);
        push(summary.exports, {
          name: e.name.text,
          kind: d?.kind ?? "variable",
          ...lineSpan(sf, d?.node ?? e),
          // The export list itself is one reference; anything beyond it is local use.
          referencedLocally: refs(local, (declarationCount.get(local) ?? 0) + 1) > 0,
          removable: false,
          inline: false,
        });
      }
    }
    if (ts.isExportAssignment(st)) {
      if (st.isExportEquals) summary.wholeModuleExport = true;
      else push(summary.exports, { name: "default", kind: "default", ...lineSpan(sf, st), referencedLocally: false, removable: false, inline: true });
    }
  }
  // module.exports = ... / exports.x = ... : treat as whole-module export (CommonJS).
  if (summary.moduleKind === "commonjs" && /\b(module\.exports|exports\.[A-Za-z_$])/.test(text)) summary.wholeModuleExport = true;

  summary.declarations = [];
  const decorated = [...new Set(declared.filter((d) => d.decorated).map((d) => d.name))];
  if (decorated.length) summary.decorated = decorated.slice(0, MAX_LIST);
  const seen = new Set<string>();
  for (const d of declared) {
    if (seen.has(d.name)) continue; // overloads / merged declarations: report once
    seen.add(d.name);
    push(summary.declarations, { name: d.name, kind: d.kind, ...lineSpanNoSnippet(sf, d.node), exported: d.exported || listedExports.has(d.name), localRefs: Math.max(0, refs(d.name, declarationCount.get(d.name) ?? 1)) });
    const local = refs(d.name, declarationCount.get(d.name) ?? 1);
    const span = lineSpan(sf, d.node);
    const sameNameDecls = declared.filter((x) => x.name === d.name).length;
    if (d.exported) {
      const isDefault = hasModifier(d.node, ts.SyntaxKind.DefaultKeyword);
      push(summary.exports, {
        name: isDefault ? "default" : d.name,
        kind: d.kind,
        ...span,
        referencedLocally: local > 0,
        removable: d.removable && sameNameDecls === 1,
        inline: true,
      });
    } else if (!listedExports.has(d.name) && local === 0) {
      const dynamicName = strings.has(d.name);
      push(summary.unusedLocals, {
        name: d.name,
        kind: d.kind,
        ...span,
        removable: d.removable && sameNameDecls === 1 && !dynamicName,
        reason: dynamicName ? "its name appears in a string in this file (possible dynamic access)" : sameNameDecls > 1 ? "declared more than once" : d.reason,
        // Classic scripts share the page's global scope: other scripts and the HTML may use it.
        scope: summary.moduleKind === "script" ? "global" : "module",
      });
    }
  }

  // ---- names used in this file (cross-file use of classic-script globals)
  const used: string[] = [];
  for (const [name, count] of counts) if (count - (declarationCount.get(name) ?? 0) > 0 && used.length < MAX_USED_NAMES) used.push(name);
  summary.usedNames = used;

  // ---- unused declarations inside functions (TypeScript compiler)
  summary.innerUnused = innerUnusedDeclarations(path, text, sf);

  // ---- unreachable code and function fingerprints
  summary.unreachable = unreachableRanges(sf);
  for (const d of declared) {
    if (d.kind !== "function" && d.kind !== "default") continue;
    const fn = d.node as ts.FunctionDeclaration;
    if (!fn.body) continue;
    const body = fn.body.getText(sf).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/\s+/g, "");
    if (body.length < 80) continue;
    push(summary.fingerprints, { name: d.name, hash: fingerprint(body), ...lineSpan(sf, fn), exported: d.exported });
  }
  return summary;
}

/** Summary of a non-code text file: references to code files, and config facts. */
export function summarizeText(path: string, text: string): TextSummary {
  const identifierStrings = new Set<string>();
  for (const m of text.matchAll(/["']([A-Za-z_$][\w$]{2,})["']/g)) if (identifierStrings.size < MAX_STRINGS) identifierStrings.add(m[1]!);
  const summary: TextSummary = { type: "text", path, pathRefs: [...stringFacts(text)].slice(0, MAX_STRINGS), identifierStrings: [...identifierStrings] };
  const globRefs = new Set<string>();
  for (const m of text.matchAll(/["'`]([^"'`\s]{2,200})["'`]/g)) if (isGlobRef(m[1]!) && globRefs.size < MAX_STRINGS) globRefs.add(m[1]!);
  if (globRefs.size) summary.globRefs = [...globRefs];
  const name = path.split("/").pop()!.toLowerCase();
  if (/^[tj]sconfig(\..+)?\.json$/.test(name)) {
    try {
      const parsed = ts.parseConfigFileTextToJson(path, text);
      const options = (parsed.config?.compilerOptions ?? {}) as { baseUrl?: string; paths?: Record<string, string[]> };
      if (options.paths || options.baseUrl) summary.aliases = { baseUrl: options.baseUrl ?? ".", paths: options.paths ?? {} };
    } catch {
      // unreadable config: aliases unknown, handled as unresolved specifiers
    }
  }
  if (name === "package.json") {
    try {
      const pkg = JSON.parse(text) as Record<string, unknown>;
      const entries: string[] = [];
      const collect = (v: unknown) => {
        if (typeof v === "string") entries.push(v);
        else if (v && typeof v === "object") Object.values(v).forEach(collect);
      };
      for (const field of ["main", "module", "browser", "types", "typings", "bin", "exports"]) collect(pkg[field]);
      const isLibrary = pkg.private !== true && ["main", "module", "exports", "bin", "types"].some((f) => pkg[f] !== undefined);
      summary.packageJson = { isLibrary, entries: entries.slice(0, MAX_LIST) };
    } catch {
      summary.packageJson = { isLibrary: true, entries: [] }; // unreadable: assume a library (safer)
    }
  }
  return summary;
}

/** Python modules are summarized by domain/code-analysis/python.ts (registered in analyzers.ts). */
export type ModuleSummarizer = (path: string, text: string) => ModuleSummary;
