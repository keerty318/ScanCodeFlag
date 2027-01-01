import type { ConditionalBehavior, PreparedFile } from "@/domain/detection/types";

/**
 * Classifies how a flag reference is used, from the structure text (comments
 * and string contents blanked) around the reference. Heuristic but
 * deterministic: it inspects the enclosing statement, not a full AST.
 */

/** Start of the statement containing `index` (after the previous ; { } or newline-at-depth). */
function statementStart(structure: string, index: number, python: boolean): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const ch = structure[i];
    if (ch === ")" || ch === "]") depth++;
    else if (ch === "(" || ch === "[") {
      if (depth === 0) continue;
      depth--;
    } else if (depth === 0 && (ch === ";" || ch === "{" || ch === "}" || ch === "\n")) {
      // A newline only ends a statement if the previous line doesn't continue it.
      if (ch === "\n") {
        const prev = structure.slice(Math.max(0, i - 200), i).trimEnd();
        // Python: only explicit backslash continuations (open brackets are tracked by
        // depth, and a trailing ":" opens a block). C-like: trailing operators continue.
        if (python ? /\\$/.test(prev) : /[(,&|?:=+\-*/!<>]$/.test(prev)) continue;
      }
      return i + 1;
    }
  }
  return 0;
}

/**
 * End of the statement containing `index`. Closers that belong to brackets
 * opened before `index` (the call or index around the key) don't end it, so
 * `flags["x"] && render()` is seen as one statement.
 */
function statementEnd(structure: string, index: number): number {
  let depth = 0;
  for (let i = index; i < structure.length; i++) {
    const ch = structure[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") {
      if (depth > 0) depth--;
    } else if (depth === 0 && (ch === ";" || ch === "{" || ch === "\n" || ch === "}")) return i;
  }
  return structure.length;
}

/** Whether an else/elif branch follows the block that starts after `from`. */
function hasElseBranch(file: PreparedFile, from: number): boolean {
  const s = file.structure;
  if (file.language === "python") {
    const lineStart = s.lastIndexOf("\n", from) + 1;
    const indent = s.slice(lineStart).match(/^[ \t]*/)![0].length;
    const lines = s.slice(lineStart).split("\n").slice(1);
    for (const line of lines) {
      if (!line.trim()) continue;
      const ind = line.match(/^[ \t]*/)![0].length;
      if (ind > indent) continue;
      return ind === indent && /^\s*(elif\b|else\s*:)/.test(line);
    }
    return false;
  }
  const open = s.indexOf("{", from);
  if (open === -1) return false;
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth === 0) return /^\s*else\b/.test(s.slice(i + 1, i + 40));
  }
  return false;
}

/**
 * Text before the key with the opening quote and the call/access expression
 * (`a.b.isEnabled(`, `flags[`, `flags.`) removed. Single character classes
 * only, so there is no catastrophic backtracking.
 */
function beforeExpression(before: string): string {
  const trimmed = before.replace(/["'`]$/, "");
  // Callee chain: identifiers, dots and empty calls (`ldclient.get().variation(`).
  const expr = trimmed.match(/(?:[\w$.]|\(\))*[([]?\s*$/)?.[0] ?? "";
  return trimmed.slice(0, trimmed.length - expr.length);
}

/** Is the reference wrapped in a negation (`!expr`, `not expr`)? */
function isNegated(before: string): boolean {
  const rest = beforeExpression(before).trimEnd();
  return /!$/.test(rest) || /\bnot$/.test(rest);
}

/** Start offset of the statement containing `keyIndex`; references sharing it share a condition. */
export function conditionStatementStart(file: PreparedFile, keyIndex: number): number {
  return statementStart(file.structure, keyIndex, file.language === "python");
}

export function analyzeConditional(file: PreparedFile, keyIndex: number): ConditionalBehavior {
  const s = file.structure;
  const start = statementStart(s, keyIndex, file.language === "python");
  const before = s.slice(start, keyIndex);
  const end = statementEnd(s, keyIndex);
  const after = s.slice(keyIndex, end);
  const statement = s.slice(start, Math.max(end, keyIndex));
  const lead = statement.trimStart();
  const negated = isNegated(before);

  let kind: ConditionalBehavior["kind"] = "none";
  if (/^(}\s*)?else\s+if\b|^elif\b/.test(lead)) kind = "else-if";
  else if (/^if\b/.test(lead)) kind = "if";
  else if (/^(switch|match|case)\b/.test(lead)) kind = "switch";
  else if (/^(while|for)\b/.test(lead)) kind = "loop";
  else if (/\?\s*[^?.:\s]/.test(after) && /:/.test(after)) kind = "ternary";
  else if (file.language === "python" && /\sif\s.+\selse\s/.test(statement)) kind = "ternary";
  else if (/(&&|\|\||\band\b|\bor\b)/.test(statement)) kind = "logical";
  else if (/^return\b/.test(lead)) kind = "return";
  else if (/^(const|let|var|final|val)\b/.test(lead) || /(^|[^=!<>])=($|[^=>])|:=/.test(before)) kind = "assignment";
  else if (/[\w$]\s*\(\s*$|,\s*$/.test(beforeExpression(before))) kind = "argument";

  const hasElse = kind === "if" || kind === "else-if" ? hasElseBranch(file, keyIndex) : false;
  return { kind, negated, hasElse };
}
