import { classifyCondition } from "@/domain/patches/flag-matcher";
import { innerBlockLines, lineSpan, newlineOf, reindent } from "@/domain/patches/text";
import { lineOf, ts } from "@/domain/patches/typescript-ast";
import type { PatchIssue, TextEdit } from "@/domain/patches/types";

/**
 * Transformation rules. Each rule looks at one AST node; when the node is a
 * flag check it either returns a single text edit that replaces the check with
 * the code production actually runs, or an "unsafe" verdict explaining why a
 * person must do it. Rules never touch code outside the node they match.
 */

export interface RuleContext {
  sourceFile: ts.SourceFile;
  text: string;
  key: string;
  /** The value the flag is permanently resolved to. */
  value: boolean;
}

export type RuleResult =
  | { kind: "edit"; edit: TextEdit; line: number; description: string }
  | { kind: "unsafe"; issue: PatchIssue };

export interface TransformationRule {
  readonly id: string;
  readonly description: string;
  /** null = the rule doesn't apply to this node. */
  apply(node: ts.Node, ctx: RuleContext): RuleResult | null;
}

// ---------------------------------------------------------------- shared checks

const STATEMENT_CONTAINERS = new Set([ts.SyntaxKind.Block, ts.SyntaxKind.SourceFile, ts.SyntaxKind.ModuleBlock, ts.SyntaxKind.CaseClause, ts.SyntaxKind.DefaultClause]);

function containerStatements(parent: ts.Node): readonly ts.Statement[] | null {
  if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isModuleBlock(parent)) return parent.statements;
  if (ts.isCaseClause(parent) || ts.isDefaultClause(parent)) return parent.statements;
  return null;
}

const unsafe = (code: PatchIssue["code"], message: string, line: number): RuleResult => ({ kind: "unsafe", issue: { code, message, line } });

/** Inside an exported module-level value (export const X = …, export default …, exported class fields). */
export function affectsPublicApi(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isFunctionLike(current) && !ts.isClassDeclaration(current)) {
      // Inside a function or method body: runtime behaviour, not an exported value.
      if ("body" in current && current.body && node.pos >= current.body.pos) return false;
    }
    if (ts.isExportAssignment(current)) return true;
    if (ts.isVariableStatement(current) && current.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
    if (ts.isPropertyDeclaration(current)) {
      const cls = current.parent;
      if (ts.isClassDeclaration(cls) && cls.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
    }
  }
  return false;
}

function declaredNames(statements: readonly ts.Statement[]): Set<string> {
  const names = new Set<string>();
  const addBinding = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  for (const s of statements) {
    if (ts.isVariableStatement(s)) s.declarationList.declarations.forEach((d) => addBinding(d.name));
    else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) names.add(s.name.text);
    else if (ts.isImportDeclaration(s) && s.importClause) {
      const c = s.importClause;
      if (c.name) names.add(c.name.text);
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) names.add(c.namedBindings.name.text);
      if (c.namedBindings && ts.isNamedImports(c.namedBindings)) c.namedBindings.elements.forEach((e) => names.add(e.name.text));
    }
  }
  return names;
}

function hasMultilineTemplate(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if ((ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.getText(sourceFile).includes("\n")) found = true;
    else n.forEachChild(visit);
  };
  visit(node);
  return found;
}

const isTerminator = (s: ts.Statement) => ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isBreakStatement(s) || ts.isContinueStatement(s);

/** Removes a statement, taking its whole line(s) when it sits on its own lines. */
function removeStatement(node: ts.Node, ctx: RuleContext): TextEdit {
  const span = lineSpan(ctx.text, node.getStart(ctx.sourceFile), node.end);
  return { start: span.start, end: span.end, text: "" };
}

/** Replaces a statement with the given kept statement(s) or block contents, re-indented. */
function replaceStatementWith(node: ts.Statement, kept: ts.Statement, ctx: RuleContext): TextEdit {
  const { text, sourceFile } = ctx;
  const span = lineSpan(text, node.getStart(sourceFile), node.end);
  const nl = newlineOf(text);
  let lines: string[];
  if (ts.isBlock(kept)) {
    lines = innerBlockLines(text, kept.getStart(sourceFile), kept.end - 1);
  } else {
    const keptSpan = lineSpan(text, kept.getStart(sourceFile), kept.end);
    lines = keptSpan.whole ? text.slice(keptSpan.start, keptSpan.end).replace(/\r?\n$/, "").split(/\r?\n/) : [kept.getText(sourceFile)];
  }
  if (!span.whole) {
    return { start: span.start, end: span.end, text: lines.map((l) => l.trim()).filter(Boolean).join(" ") };
  }
  if (!lines.length) return { start: span.start, end: span.end, text: "" };
  return { start: span.start, end: span.end, text: reindent(lines, span.indent).join(nl) + nl };
}

// ---------------------------------------------------------------- rules

/**
 * if (flag) { A } else { B }   → A or B
 * if (!flag) { return x; } rest → rest           (flag ON)
 * else if (flag) { A } …       → else { A } / else …
 */
export const ifStatementRule: TransformationRule = {
  id: "if-statement",
  description: "Replaces an if/else on the flag with the branch production runs.",
  apply(node, ctx) {
    if (!ts.isIfStatement(node)) return null;
    const line = lineOf(ctx.sourceFile, node.getStart(ctx.sourceFile));
    const cond = classifyCondition(node.expression, ctx.key);
    if (cond.kind === "none") return null;
    if (cond.kind === "mixed") return unsafe("MULTIPLE_CONDITIONS", "The flag is combined with other conditions; simplifying it needs a person.", line);
    if (affectsPublicApi(node)) return unsafe("PUBLIC_API_IMPACT", "The check is part of an exported value.", line);

    const conditionTrue = ctx.value !== cond.negated;
    const keepWord = conditionTrue ? "then" : "else";

    // else-if: the node is the else branch of its parent if.
    if (ts.isIfStatement(node.parent) && node.parent.elseStatement === node) {
      const start = node.getStart(ctx.sourceFile);
      if (conditionTrue) {
        return { kind: "edit", edit: { start, end: node.end, text: node.thenStatement.getText(ctx.sourceFile) }, line, description: "Kept the else-if branch production runs." };
      }
      if (node.elseStatement) {
        return { kind: "edit", edit: { start, end: node.end, text: node.elseStatement.getText(ctx.sourceFile) }, line, description: "Removed an else-if branch production never runs." };
      }
      return { kind: "edit", edit: { start: node.parent.thenStatement.end, end: node.end, text: "" }, line, description: "Removed an else-if branch production never runs." };
    }

    const kept = conditionTrue ? node.thenStatement : node.elseStatement;
    const keptStatements = !kept ? [] : ts.isBlock(kept) ? kept.statements : [kept];
    const siblings = containerStatements(node.parent);

    if (!siblings || !STATEMENT_CONTAINERS.has(node.parent.kind)) {
      // e.g. `for (…) if (flag) x();` — only a single kept statement can replace it safely.
      if (keptStatements.length !== 1) {
        return unsafe("NON_BLOCK_PARENT", "The check is the body of another statement; removing it needs a person.", line);
      }
      return { kind: "edit", edit: { start: node.getStart(ctx.sourceFile), end: node.end, text: keptStatements[0]!.getText(ctx.sourceFile) }, line, description: `Kept the ${keepWord} branch.` };
    }

    if (kept && keptStatements.length) {
      if (ts.isBlock(kept)) {
        const outer = declaredNames(siblings.filter((s) => s !== node));
        const clash = [...declaredNames(kept.statements)].filter((n) => outer.has(n));
        if (clash.length) return unsafe("SCOPE_CONFLICT", `Unwrapping the branch would redeclare ${clash.map((n) => `\`${n}\``).join(", ")}.`, line);
      }
      const index = siblings.indexOf(node);
      if (isTerminator(keptStatements[keptStatements.length - 1]!) && index < siblings.length - 1) {
        return unsafe("UNREACHABLE_CODE", "The kept branch always exits, which would leave the code after it unreachable.", line);
      }
      if (hasMultilineTemplate(kept, ctx.sourceFile)) {
        return unsafe("MULTILINE_TEMPLATE", "The kept branch contains a multi-line template literal that re-indenting would change.", line);
      }
      return { kind: "edit", edit: replaceStatementWith(node, kept, ctx), line, description: `Kept the ${keepWord} branch and removed the flag check.` };
    }
    return { kind: "edit", edit: removeStatement(node, ctx), line, description: "Removed a branch production never runs." };
  },
};

/** flag ? a : b → a or b (parenthesised when needed). */
export const conditionalExpressionRule: TransformationRule = {
  id: "conditional-expression",
  description: "Replaces a ternary on the flag with the value production uses.",
  apply(node, ctx) {
    if (!ts.isConditionalExpression(node)) return null;
    const line = lineOf(ctx.sourceFile, node.getStart(ctx.sourceFile));
    const cond = classifyCondition(node.condition, ctx.key);
    if (cond.kind === "none") return null;
    if (cond.kind === "mixed") return unsafe("MULTIPLE_CONDITIONS", "The flag is combined with other conditions in a ternary.", line);
    if (affectsPublicApi(node)) return unsafe("PUBLIC_API_IMPACT", "The ternary defines an exported value.", line);
    const chosen = ctx.value !== cond.negated ? node.whenTrue : node.whenFalse;
    if (hasMultilineTemplate(chosen, ctx.sourceFile)) return unsafe("MULTILINE_TEMPLATE", "The kept value is a multi-line template literal.", line);
    let text = chosen.getText(ctx.sourceFile);
    const loose = ts.isBinaryExpression(chosen) || ts.isConditionalExpression(chosen) || ts.isArrowFunction(chosen) || ts.isYieldExpression(chosen) || ts.isAsExpression(chosen);
    const parentAccepts =
      ts.isParenthesizedExpression(node.parent) ||
      ts.isVariableDeclaration(node.parent) ||
      ts.isReturnStatement(node.parent) ||
      ts.isExpressionStatement(node.parent) ||
      ts.isPropertyAssignment(node.parent) ||
      ts.isJsxExpression(node.parent) ||
      (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node as ts.Expression)) ||
      ts.isArrayLiteralExpression(node.parent);
    if (loose && !parentAccepts) text = `(${text})`;
    return { kind: "edit", edit: { start: node.getStart(ctx.sourceFile), end: node.end, text }, line, description: "Replaced a ternary with the value production uses." };
  },
};

/**
 * flag && run();  /  !flag || run();   (statements)
 * {flag && <New />}                    (JSX)
 */
export const logicalExpressionRule: TransformationRule = {
  id: "logical-expression",
  description: "Replaces `flag && action` statements and JSX conditionals.",
  apply(node, ctx) {
    if (!ts.isBinaryExpression(node)) return null;
    const op = node.operatorToken.kind;
    if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) return null;
    const cond = classifyCondition(node.left, ctx.key);
    if (cond.kind !== "flag") return null;
    const line = lineOf(ctx.sourceFile, node.getStart(ctx.sourceFile));
    if (classifyCondition(node.right, ctx.key).kind !== "none") return unsafe("MULTIPLE_CONDITIONS", "The flag appears on both sides of a logical expression.", line);
    const leftTrue = ctx.value !== cond.negated;
    const runsRight = op === ts.SyntaxKind.AmpersandAmpersandToken ? leftTrue : !leftTrue;

    if (ts.isExpressionStatement(node.parent) && node.parent.expression === node) {
      const statement = node.parent;
      if (runsRight) {
        return { kind: "edit", edit: { start: node.getStart(ctx.sourceFile), end: node.end, text: node.right.getText(ctx.sourceFile) }, line, description: "Kept the action and removed the flag check." };
      }
      if (!containerStatements(statement.parent)) return unsafe("NON_BLOCK_PARENT", "The statement is the body of another statement.", line);
      return { kind: "edit", edit: removeStatement(statement, ctx), line, description: "Removed an action production never runs." };
    }
    if (ts.isJsxExpression(node.parent) && op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (runsRight) {
        return { kind: "edit", edit: { start: node.getStart(ctx.sourceFile), end: node.end, text: node.right.getText(ctx.sourceFile) }, line, description: "Always renders the element." };
      }
      const jsx = node.parent;
      const span = lineSpan(ctx.text, jsx.getStart(ctx.sourceFile), jsx.end);
      return { kind: "edit", edit: { start: span.start, end: span.end, text: "" }, line, description: "Removed an element production never renders." };
    }
    return unsafe("UNSUPPORTED_REFERENCE", "The flag's value is used in an expression; replacing it could change types or behaviour.", line);
  },
};

export const DEFAULT_RULES: readonly TransformationRule[] = [ifStatementRule, conditionalExpressionRule, logicalExpressionRule];
