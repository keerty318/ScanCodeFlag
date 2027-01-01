import { parseSource, ts } from "@/domain/patches/typescript-ast";
import { snippetOf } from "@/domain/code-analysis/summary";

/**
 * Unused declarations inside functions, as reported by the TypeScript
 * compiler's own `noUnusedLocals` check (diagnostic 6133 "declared but its
 * value is never read"). One file at a time, without type libraries or module
 * resolution: the check is purely about scopes inside the file, so it doesn't
 * need them. Top-level declarations are left to the module/global analysis
 * (they can be used from other files); parameters are never reported.
 */

export interface InnerUnused {
  name: string;
  kind: "variable" | "function" | "class";
  startLine: number;
  endLine: number;
  /** Line of the enclosing function, and its name when it has one. */
  container: string;
  /** Its initializer may have side effects (a call, `new`, `await`…), so deleting the whole statement could change behaviour. */
  sideEffects: boolean;
  /** Part of a destructuring pattern or a multi-variable statement. */
  shared: boolean;
  /** Lines where it is still assigned (written but never read): remove those too. */
  writes: number[];
  snippet: string;
}

const UNUSED_CODES = new Set([6133, 6196]);
const MAX = 200;

const OPTIONS: ts.CompilerOptions = {
  noLib: true,
  noResolve: true,
  allowJs: true,
  checkJs: true,
  noUnusedLocals: true,
  noEmit: true,
  types: [],
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.Preserve,
};

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | null {
  let p: ts.Node | undefined = node.parent;
  while (p && !ts.isSourceFile(p)) {
    if (ts.isFunctionLike(p)) return p;
    p = p.parent;
  }
  return null;
}

function hasSideEffects(init: ts.Expression | undefined): boolean {
  if (!init) return false;
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n)) return; // function bodies don't run on declaration
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n) || ts.isDeleteExpression(n)) found = true;
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) found = true;
    else if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) found = n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken;
    else n.forEachChild(visit);
  };
  visit(init);
  return found;
}

/** Function-scoped unused declarations of one JavaScript/TypeScript file. */
export function innerUnusedDeclarations(path: string, text: string, sourceFile?: ts.SourceFile): InnerUnused[] {
  const sf = sourceFile ?? parseSource(path, text);
  const host = ts.createCompilerHost(OPTIONS);
  host.getSourceFile = (f) => (f === path ? sf : undefined);
  host.fileExists = (f) => f === path;
  host.readFile = (f) => (f === path ? text : undefined);
  host.writeFile = () => undefined;
  let diagnostics: readonly ts.Diagnostic[];
  try {
    const program = ts.createProgram({ rootNames: [path], options: OPTIONS, host });
    diagnostics = program.getSemanticDiagnostics(sf);
  } catch {
    return []; // the checker can't handle this file: report nothing rather than guess
  }
  const out: InnerUnused[] = [];
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  for (const d of diagnostics) {
    if (!UNUSED_CODES.has(d.code) || d.start === undefined || out.length >= MAX) continue;
    let node: ts.Node | undefined = findNode(sf, d.start);
    while (node && !ts.isIdentifier(node)) node = node.parent;
    const decl = node?.parent;
    if (!decl || !node) continue;
    let kind: InnerUnused["kind"] | null = null;
    let statement: ts.Node = decl;
    let sideEffects = false;
    let shared = false;
    if (ts.isVariableDeclaration(decl) && decl.name === node) {
      kind = "variable";
      const list = decl.parent;
      statement = ts.isVariableDeclarationList(list) && ts.isVariableStatement(list.parent) ? list.parent : decl;
      shared = ts.isVariableDeclarationList(list) && list.declarations.length > 1;
      sideEffects = hasSideEffects(decl.initializer);
    } else if (ts.isBindingElement(decl)) {
      kind = "variable";
      shared = true;
    } else if (ts.isFunctionDeclaration(decl) && decl.name === node) {
      kind = "function";
    } else if (ts.isClassDeclaration(decl) && decl.name === node) {
      kind = "class";
      sideEffects = (ts.getDecorators(decl) ?? []).length > 0;
    }
    if (!kind) continue; // parameters, imports, type parameters…: handled elsewhere or not reported
    const fn = enclosingFunction(decl);
    if (!fn) continue; // top level: module/global analysis decides
    const startLine = line(statement.getStart(sf));
    const endLine = line(statement.getEnd());
    const fnName = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : null;
    const writes = kind === "variable" ? assignmentLines(sf, fn, node.text, node) : [];
    out.push({
      name: node.text,
      kind,
      startLine,
      endLine,
      container: `${fnName ? `${fnName}()` : "a function"} at line ${line(fn.getStart(sf))}`,
      sideEffects,
      shared,
      writes,
      snippet: snippetOf(text, startLine, endLine),
    });
  }
  return out;
}

/** Lines inside `scope` that assign to `name` (x = …, x += …, x++, --x), besides its declaration. */
function assignmentLines(sf: ts.SourceFile, scope: ts.Node, name: string, declared: ts.Identifier): number[] {
  const lines = new Set<number>();
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n !== declared && n.text === name) {
      const p = n.parent;
      const assigned =
        (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken));
      if (assigned) lines.add(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    }
    n.forEachChild(visit);
  };
  scope.forEachChild(visit);
  return [...lines].slice(0, 20);
}

function findNode(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (n: ts.Node) => {
    if (pos >= n.getStart(sf) && pos < n.getEnd()) {
      found = n;
      n.forEachChild(visit);
    }
  };
  sf.forEachChild(visit);
  return found;
}
