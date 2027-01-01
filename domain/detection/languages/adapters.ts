import { lex, lineStarts, type LexerSpec } from "@/domain/detection/languages/lexer";
import type { Language, PreparedFile, Scope } from "@/domain/detection/types";

/**
 * Language adapters: lexical rules, scope detection (functions/classes) and
 * file-extension mapping. Brace languages share one block matcher; Python
 * uses indentation.
 */
export interface LanguageAdapter {
  readonly language: Language;
  readonly extensions: readonly string[];
  prepare(path: string, content: string): PreparedFile;
}

const C_COMMENTS: Pick<LexerSpec, "lineComments" | "blockComments"> = {
  lineComments: ["//"],
  blockComments: [["/*", "*/"]],
};

const SPECS: Record<Language, LexerSpec> = {
  javascript: {
    ...C_COMMENTS,
    quotes: [
      { open: "`", close: "`", escapes: true, multiline: true },
      { open: '"', close: '"', escapes: true, multiline: false },
      { open: "'", close: "'", escapes: true, multiline: false },
    ],
  },
  typescript: {
    ...C_COMMENTS,
    quotes: [
      { open: "`", close: "`", escapes: true, multiline: true },
      { open: '"', close: '"', escapes: true, multiline: false },
      { open: "'", close: "'", escapes: true, multiline: false },
    ],
  },
  java: {
    ...C_COMMENTS,
    quotes: [
      { open: '"""', close: '"""', escapes: true, multiline: true },
      { open: '"', close: '"', escapes: true, multiline: false },
      { open: "'", close: "'", escapes: true, multiline: false },
    ],
  },
  go: {
    ...C_COMMENTS,
    quotes: [
      { open: "`", close: "`", escapes: false, multiline: true },
      { open: '"', close: '"', escapes: true, multiline: false },
      { open: "'", close: "'", escapes: true, multiline: false },
    ],
  },
  python: {
    lineComments: ["#"],
    blockComments: [],
    quotes: [
      { open: '"""', close: '"""', escapes: true, multiline: true },
      { open: "'''", close: "'''", escapes: true, multiline: true },
      { open: '"', close: '"', escapes: true, multiline: false },
      { open: "'", close: "'", escapes: true, multiline: false },
    ],
    stringPrefixes: /[rRbBfFuU]/,
  },
};

// ---------- brace-language scopes ----------

/** Offset just past the `}` matching the first `{` at or after `from`, or -1. */
function blockEnd(structure: string, from: number): number {
  const open = structure.indexOf("{", from);
  if (open === -1) return -1;
  let depth = 0;
  for (let i = open; i < structure.length; i++) {
    const ch = structure[i];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return structure.length;
}

interface DeclarationPattern {
  kind: Scope["kind"];
  regex: RegExp;
  /** Capture group index of the name. */
  group: number;
}

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try", "new", "with"]);

const DECLARATIONS: Record<Exclude<Language, "python">, DeclarationPattern[]> = {
  javascript: [],
  typescript: [],
  java: [
    { kind: "class", regex: /\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g, group: 1 },
    // Return type + name + params + optional throws, followed by `{` (not `;`).
    {
      kind: "function",
      regex: /(?:^|\n)[ \t]*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|default|native)\s+)*(?:<[^>]+>\s*)?[\w.$<>[\],? ]+?\s+([A-Za-z_$][\w$]*)\s*\([^;{)]*\)\s*(?:throws\s+[\w.,\s]+)?\{/g,
      group: 1,
    },
  ],
  go: [
    { kind: "class", regex: /\btype\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/g, group: 1 },
    { kind: "function", regex: /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/g, group: 1 },
  ],
};

const JS_DECLARATIONS: DeclarationPattern[] = [
  { kind: "class", regex: /\bclass\s+([A-Za-z_$][\w$]*)/g, group: 1 },
  { kind: "function", regex: /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g, group: 1 },
  // const name = (…) => / async function / function expression
  {
    kind: "function",
    regex: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^()]*(?:\([^()]*\)[^()]*)*\)\s*(?::\s*[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/g,
    group: 1,
  },
  // class methods / object methods: name(…) {   (not keywords)
  {
    kind: "function",
    regex: /(?:^|\n)[ \t]*(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;{}]*\)\s*(?::\s*[^{;]+)?\{/g,
    group: 1,
  },
];
DECLARATIONS.javascript = JS_DECLARATIONS;
DECLARATIONS.typescript = JS_DECLARATIONS;

function braceScopes(structure: string, patterns: DeclarationPattern[]): Scope[] {
  const scopes: Scope[] = [];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    for (const m of structure.matchAll(pattern.regex)) {
      const name = m[pattern.group]!;
      if (KEYWORDS.has(name)) continue;
      const start = m.index! + m[0].indexOf(name);
      const end = blockEnd(structure, start);
      if (end === -1) continue;
      // Arrow functions with expression bodies: scope to the end of the line.
      const nextBrace = structure.indexOf("{", start);
      const lineEnd = structure.indexOf("\n", start);
      const bodyEnd = pattern.kind === "function" && lineEnd !== -1 && nextBrace > lineEnd && /=>/.test(m[0]) ? lineEnd : end;
      const key = `${pattern.kind}:${start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      scopes.push({ kind: pattern.kind, name, start, end: bodyEnd });
    }
  }
  return scopes;
}

// ---------- python scopes ----------

function pythonScopes(structure: string): Scope[] {
  const lines = structure.split("\n");
  const offsets = lineStarts(structure);
  const scopes: Scope[] = [];
  const indentOf = (line: string) => line.match(/^[ \t]*/)![0].replace(/\t/g, "    ").length;
  lines.forEach((line, i) => {
    const m = line.match(/^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/);
    if (!m) return;
    const indent = indentOf(line);
    let endLine = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === "") continue;
      if (indentOf(lines[j]!) <= indent) {
        endLine = j;
        break;
      }
    }
    scopes.push({
      kind: m[2] === "def" ? "function" : "class",
      name: m[3]!,
      start: offsets[i]! + m[1]!.length,
      end: endLine < offsets.length ? offsets[endLine]! : structure.length,
    });
  });
  return scopes;
}

// ---------- adapters ----------

function adapter(language: Language, extensions: string[]): LanguageAdapter {
  return {
    language,
    extensions,
    prepare(path, content) {
      const { code, structure, strings } = lex(content, SPECS[language]);
      const scopes = language === "python" ? pythonScopes(structure) : braceScopes(structure, DECLARATIONS[language]);
      return { path, language, content, code, structure, strings, scopes, lineStarts: lineStarts(content) };
    },
  };
}

const JS_SCRIPT_TYPES = new Set(["", "text/javascript", "application/javascript", "module", "text/ecmascript", "application/ecmascript"]);

/**
 * Keeps only the code of inline `<script>` blocks (no `src`, JavaScript type)
 * and blanks everything else with spaces, so offsets, line numbers and
 * snippets still point at the original HTML file.
 */
export function inlineScriptCode(html: string): string {
  const out = html.replace(/[^\r\n]/g, " ").split("");
  const blocks = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (let m = blocks.exec(html); m; m = blocks.exec(html)) {
    const attrs = m[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]*)/i.exec(attrs)?.[1]?.toLowerCase() ?? "";
    if (!JS_SCRIPT_TYPES.has(type)) continue;
    const start = m.index + m[0].indexOf(">") + 1;
    for (let i = 0; i < (m[2] ?? "").length; i++) out[start + i] = html[start + i]!;
  }
  return out.join("");
}

const javascript = adapter("javascript", [".js", ".jsx", ".mjs", ".cjs"]);

/** HTML pages: only inline `<script>` JavaScript is scanned (markup and external scripts aren't). */
const html: LanguageAdapter = {
  language: "javascript",
  extensions: [".html", ".htm"],
  prepare(path, content) {
    return { ...javascript.prepare(path, inlineScriptCode(content)), content };
  },
};

export const LANGUAGE_ADAPTERS: readonly LanguageAdapter[] = [
  adapter("typescript", [".ts", ".tsx", ".mts", ".cts"]),
  javascript,
  adapter("python", [".py"]),
  adapter("java", [".java"]),
  adapter("go", [".go"]),
  html,
];

/** File extensions the scanner reads as source (for messages and settings). */
export const SOURCE_EXTENSIONS: readonly string[] = LANGUAGE_ADAPTERS.flatMap((a) => a.extensions);

export function adapterForPath(path: string): LanguageAdapter | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".min.js")) return null;
  return LANGUAGE_ADAPTERS.find((a) => a.extensions.some((ext) => lower.endsWith(ext))) ?? null;
}

/** Innermost function and class enclosing an offset. */
export function enclosingScopes(scopes: Scope[], index: number): { fn: string | null; cls: string | null } {
  let fn: Scope | null = null;
  let cls: Scope | null = null;
  for (const s of scopes) {
    if (index < s.start || index >= s.end) continue;
    if (s.kind === "function" && (!fn || s.start >= fn.start)) fn = s;
    if (s.kind === "class" && (!cls || s.start >= cls.start)) cls = s;
  }
  return { fn: fn?.name ?? null, cls: cls?.name ?? null };
}

/** Go methods: the receiver type acts as the "class". */
export function goReceiverAt(file: PreparedFile, fnName: string | null, index: number): string | null {
  if (file.language !== "go" || !fnName) return null;
  const before = file.structure.slice(0, index);
  const re = new RegExp(`func\\s+\\(\\s*\\w+\\s+\\*?([A-Za-z_]\\w*)[^)]*\\)\\s*${fnName}\\s*\\(`, "g");
  let last: string | null = null;
  for (const m of before.matchAll(re)) last = m[1]!;
  return last;
}
