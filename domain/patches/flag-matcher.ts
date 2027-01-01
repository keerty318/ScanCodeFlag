import { ts } from "@/domain/patches/typescript-ast";

/**
 * Recognises how a flag is referenced in code. Only boolean checks of the
 * literal key are transformable:
 *   isEnabled("key"), client.variation("key", ctx, false), getBoolean("key"),
 *   flags["key"], flags.key  (and the same negated / compared to true|false)
 * Everything else that mentions the key is an unsupported reference.
 */

const FLAG_OBJECT = /^(flags|features|featureFlags|feature_flags|toggles|featureToggles)$/i;
const FLAG_FUNCTION = /(enabled|variation|flag|feature|toggle|getboolean|treatment|ison|isoff|evaluate)/i;

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isStringLiteralLike(node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

/** `isEnabled("key")`-style call (first argument is the literal key). */
export function isFlagCall(node: ts.Node, key: string): node is ts.CallExpression {
  return ts.isCallExpression(node) && isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === key;
}

/** `flags["key"]` or `flags.key`. */
export function isFlagLookup(node: ts.Node, key: string): boolean {
  if (ts.isElementAccessExpression(node)) {
    return isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === key && ts.isIdentifier(node.expression) && FLAG_OBJECT.test(node.expression.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === key && ts.isIdentifier(node.expression) && FLAG_OBJECT.test(node.expression.text);
  }
  return false;
}

export function isFlagReference(node: ts.Node, key: string): boolean {
  return isFlagCall(node, key) || isFlagLookup(node, key);
}

/** A flag-looking call whose name argument isn't a literal: it might evaluate any flag. */
export function isDynamicFlagCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || !FLAG_FUNCTION.test(calleeName(node))) return false;
  const first = node.arguments[0];
  return !!first && !isStringLiteralLike(first) && !ts.isNumericLiteral(first) && !ts.isObjectLiteralExpression(first) && !ts.isArrowFunction(first) && !ts.isFunctionExpression(first);
}

export type ConditionKind =
  | { kind: "flag"; negated: boolean; reference: ts.Node }
  /** The flag appears together with other conditions (&&, ||, comparisons…). */
  | { kind: "mixed" }
  | { kind: "none" };

function containsFlag(node: ts.Node, key: string): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (isFlagReference(n, key)) found = true;
    else n.forEachChild(visit);
  };
  visit(node);
  return found;
}

/**
 * Classifies a condition: exactly the flag check (optionally negated, or
 * compared with a boolean literal), mixed with other logic, or unrelated.
 */
export function classifyCondition(expression: ts.Expression, key: string): ConditionKind {
  let negated = false;
  let current = unwrap(expression);
  for (;;) {
    if (ts.isPrefixUnaryExpression(current) && current.operator === ts.SyntaxKind.ExclamationToken) {
      negated = !negated;
      current = unwrap(current.operand);
      continue;
    }
    if (ts.isBinaryExpression(current)) {
      const op = current.operatorToken.kind;
      const equality = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
      const inequality = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      if (equality || inequality) {
        const left = unwrap(current.left);
        const right = unwrap(current.right);
        const literal = [left, right].find((n) => n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword);
        const other = literal === left ? right : left;
        if (literal && isFlagReference(other, key)) {
          const isTrue = literal.kind === ts.SyntaxKind.TrueKeyword;
          // flag === true → flag; flag === false → !flag; !== flips again.
          if (!isTrue) negated = !negated;
          if (inequality) negated = !negated;
          current = other;
          continue;
        }
      }
    }
    break;
  }
  if (isFlagReference(current, key)) return { kind: "flag", negated, reference: current };
  return containsFlag(expression, key) ? { kind: "mixed" } : { kind: "none" };
}

/**
 * Every place the key is mentioned in the file (string literals equal to the
 * key, flags.key lookups, process.env.KEY). Transformations must account for
 * all of them; leftovers mean manual review.
 */
export function findKeyOccurrences(sourceFile: ts.SourceFile, key: string): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    if (isStringLiteralLike(n) && n.text === key) out.push(n);
    else if (ts.isPropertyAccessExpression(n) && n.name.text === key) out.push(n.name);
    n.forEachChild(visit);
  };
  visit(sourceFile);
  return out;
}
