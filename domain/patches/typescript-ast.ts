import ts from "typescript";

/**
 * Thin wrapper over the TypeScript compiler API, used to parse JavaScript and
 * TypeScript (incl. JSX) for both transformation and syntax validation.
 */

const EXTENSIONS: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

export function extensionOf(path: string): string {
  const m = /(\.[A-Za-z0-9]+)$/.exec(path);
  return m ? m[1]!.toLowerCase() : "";
}

export function isDeclarationFile(path: string): boolean {
  return /\.d\.[cm]?ts$/i.test(path);
}

/** Script kind for supported files, or null (Python, Go, Java… are not auto-transformed). */
export function scriptKindFor(path: string): ts.ScriptKind | null {
  return EXTENSIONS[extensionOf(path)] ?? null;
}

export function languageFor(path: string): string {
  const kind = scriptKindFor(path);
  if (kind === ts.ScriptKind.TS || kind === ts.ScriptKind.TSX) return "typescript";
  if (kind === ts.ScriptKind.JS || kind === ts.ScriptKind.JSX) return "javascript";
  const ext = extensionOf(path);
  return { ".py": "python", ".go": "go", ".java": "java", ".kt": "kotlin", ".rb": "ruby" }[ext] ?? (ext.slice(1) || "unknown");
}

export function parseSource(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindFor(path) ?? ts.ScriptKind.TS);
}

export interface SyntaxError {
  line: number;
  message: string;
}

/** Syntax errors only (no type checking), via the public Program API. */
export function syntaxErrors(path: string, text: string): SyntaxError[] {
  const fileName = path.replace(/^\/+/, "") || "file.ts";
  const sourceFile = parseSource(fileName, text);
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === fileName ? sourceFile : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
  };
  const program = ts.createProgram({
    rootNames: [fileName],
    options: { noLib: true, noResolve: true, allowJs: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest },
    host,
  });
  return program.getSyntacticDiagnostics(sourceFile).map((d) => ({
    line: d.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(d.start).line + 1 : 0,
    message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  }));
}

export function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

/** Depth-first visit of every node. */
export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

export { ts };
