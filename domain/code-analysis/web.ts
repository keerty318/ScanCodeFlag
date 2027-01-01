import { parse as parseHtml } from "parse5";
import postcss from "postcss";
import { referencedNames } from "@/domain/patches/imports";
import { parseSource, syntaxErrors, ts } from "@/domain/patches/typescript-ast";
import { isDynamicGlobalAccess, MAX_IMPORTS, snippetOf, type ImportRecord } from "@/domain/code-analysis/summary";

/**
 * Web files for unused-code analysis: HTML pages (parsed with parse5) and CSS
 * stylesheets (parsed with postcss). Nothing is executed. An HTML page is an
 * entry point: the scripts and stylesheets it loads are used, classic scripts
 * on a page share one global scope, and inline scripts and event-handler
 * attributes (onclick="…") are parsed with the TypeScript parser to find the
 * names they use.
 */

const MAX_LIST = 300;
const MAX_NAMES = 3000;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
export interface ScriptRef {
  src: string;
  /** type="module": an ES module (its own scope); otherwise a classic script sharing the page's global scope. */
  module: boolean;
  line: number;
}

/** A top-level declaration in an inline <script> (global for classic scripts). */
export interface InlineDeclaration {
  name: string;
  kind: "function" | "class" | "variable";
  /** Line in the HTML file. */
  startLine: number;
  endLine: number;
  /** References inside the same inline script. */
  localRefs: number;
  snippet: string;
}

export interface HtmlSummary {
  type: "html";
  path: string;
  parseOk: boolean;
  /** <script src>. */
  scripts: ScriptRef[];
  /** <link rel="stylesheet" href>. */
  stylesheets: { href: string; line: number }[];
  /** Every local reference (scripts, stylesheets, links, images, iframes, forms…). */
  pathRefs: string[];
  /** Imports of inline module scripts. */
  imports: ImportRecord[];
  /** More inline-module imports than MAX_IMPORTS: some weren't recorded. */
  importsTruncated?: boolean;
  inlineScripts: number;
  eventHandlers: number;
  inlineDeclarations: InlineDeclaration[];
  /** Names used by inline scripts and event-handler attributes. */
  usedNames: string[];
  identifierStrings: string[];
  /** eval / new Function / string timers / window[expr] in inline code. */
  dynamicLoading: boolean;
  dynamicGlobalAccess: boolean;
  /** Inline scripts that couldn't be parsed (their names are unknown). */
  unparsedInline: number;
}

export interface CssSummary {
  type: "css";
  path: string;
  parseOk: boolean;
  /** @import targets. */
  imports: { specifier: string; line: number }[];
  /** @import and url() references. */
  pathRefs: string[];
  identifierStrings: string[];
}

/** Facts about a piece of JavaScript: names it uses, its top-level declarations, dynamic access. */
export interface ScriptFacts {
  parseOk: boolean;
  usedNames: Set<string>;
  declarations: { name: string; kind: InlineDeclaration["kind"]; startLine: number; endLine: number; localRefs: number; node: ts.Statement }[];
  identifierStrings: Set<string>;
  imports: ImportRecord[];
  dynamicLoading: boolean;
  dynamicGlobalAccess: boolean;
  sourceFile: ts.SourceFile | null;
}

/** Top-level declarations of a script (function, class, var/let/const with an identifier). */
function topLevel(sf: ts.SourceFile) {
  const out: { name: string; kind: InlineDeclaration["kind"]; node: ts.Statement }[] = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) out.push({ name: st.name.text, kind: "function", node: st });
    else if (ts.isClassDeclaration(st) && st.name) out.push({ name: st.name.text, kind: "class", node: st });
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.push({ name: d.name.text, kind: "variable", node: st });
  }
  return out;
}

/** Parses JavaScript with the TypeScript parser and collects the names it uses. */
export function scriptFacts(code: string, virtualPath = "inline.js"): ScriptFacts {
  const facts: ScriptFacts = { parseOk: false, usedNames: new Set(), declarations: [], identifierStrings: new Set(), imports: [], dynamicLoading: false, dynamicGlobalAccess: false, sourceFile: null };
  if (syntaxErrors(virtualPath, code).length) return facts;
  const sf = parseSource(virtualPath, code);
  facts.parseOk = true;
  facts.sourceFile = sf;
  const counts = referencedNames(sf);
  const declared = topLevel(sf);
  const declarationCount = new Map<string, number>();
  for (const d of declared) declarationCount.set(d.name, (declarationCount.get(d.name) ?? 0) + 1);
  for (const [name, count] of counts) {
    if (count - (declarationCount.get(name) ?? 0) > 0 && facts.usedNames.size < MAX_NAMES) facts.usedNames.add(name);
  }
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const seen = new Set<string>();
  for (const d of declared) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    facts.declarations.push({ name: d.name, kind: d.kind, startLine: line(d.node.getStart(sf)), endLine: line(d.node.getEnd()), localRefs: Math.max(0, (counts.get(d.name) ?? 0) - (declarationCount.get(d.name) ?? 1)), node: d.node });
  }
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) && IDENTIFIER.test(n.text) && facts.identifierStrings.size < MAX_NAMES) facts.identifierStrings.add(n.text);
    if (ts.isElementAccessExpression(n) && isDynamicGlobalAccess(n)) facts.dynamicGlobalAccess = true;
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg = n.arguments[0];
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        if (arg && ts.isStringLiteralLike(arg)) facts.imports.push({ specifier: arg.text, line: line(n.getStart(sf)), kind: "dynamic", names: ["*"] });
        else facts.dynamicLoading = true;
      }
      if (ts.isIdentifier(callee) && callee.text === "eval") facts.dynamicLoading = true;
      // setTimeout("doThing()") evaluates a string as code.
      if (ts.isIdentifier(callee) && (callee.text === "setTimeout" || callee.text === "setInterval") && arg && ts.isStringLiteralLike(arg)) facts.dynamicLoading = true;
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Function") facts.dynamicLoading = true;
    n.forEachChild(visit);
  };
  visit(sf);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const clause = st.importClause;
      const names: string[] = [];
      if (clause?.name) names.push("default");
      const nb = clause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) names.push("*");
      else if (nb) for (const el of nb.elements) names.push((el.propertyName ?? el.name).text);
      facts.imports.push({ specifier: st.moduleSpecifier.text, line: line(st.getStart(sf)), kind: clause ? "static" : "side_effect", names: clause ? names : ["*"] });
    }
  }
  return facts;
}

// ---------------------------------------------------------------- HTML

interface P5Attr {
  name: string;
  value: string;
}
interface P5Location {
  startLine: number;
  endLine: number;
  attrs?: Record<string, { startLine: number }>;
}
interface P5Node {
  nodeName: string;
  tagName?: string;
  attrs?: P5Attr[];
  value?: string;
  childNodes?: P5Node[];
  content?: P5Node;
  sourceCodeLocation?: P5Location | null;
}

const JS_TYPES = new Set(["", "text/javascript", "application/javascript", "module", "text/ecmascript", "application/ecmascript"]);
/** Attributes whose value is a URL that can point at a file in the repository. */
const URL_ATTRS: Record<string, string[]> = {
  a: ["href"],
  link: ["href"],
  script: ["src"],
  img: ["src"],
  source: ["src"],
  iframe: ["src"],
  frame: ["src"],
  embed: ["src"],
  object: ["data"],
  form: ["action"],
  audio: ["src"],
  video: ["src", "poster"],
  track: ["src"],
  input: ["src"],
};

/** A local file reference (not a URL with a scheme, not an in-page anchor or a data/mail link). */
function localRef(value: string): string | null {
  const v = value.trim();
  if (!v || v.startsWith("#") || v.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(v) || v.includes("{{") || v.includes("${")) return null;
  return v.split(/[?#]/)[0]!.slice(0, 500) || null;
}

/** Summary of an HTML page (parse5; inline code with the TypeScript parser). */
export function summarizeHtml(path: string, text: string): HtmlSummary {
  const summary: HtmlSummary = {
    type: "html",
    path,
    parseOk: true,
    scripts: [],
    stylesheets: [],
    pathRefs: [],
    imports: [],
    inlineScripts: 0,
    eventHandlers: 0,
    inlineDeclarations: [],
    usedNames: [],
    identifierStrings: [],
    dynamicLoading: false,
    dynamicGlobalAccess: false,
    unparsedInline: 0,
  };
  let doc: P5Node;
  try {
    doc = parseHtml(text, { sourceCodeLocationInfo: true }) as unknown as P5Node;
  } catch {
    // parse5 recovers from almost anything; this is a last resort.
    return { ...summary, parseOk: false };
  }
  const used = new Set<string>();
  const strings = new Set<string>();
  const refs = new Set<string>();
  const absorb = (facts: ScriptFacts) => {
    for (const n of facts.usedNames) if (used.size < MAX_NAMES) used.add(n);
    for (const s of facts.identifierStrings) if (strings.size < MAX_NAMES) strings.add(s);
    if (facts.dynamicLoading) summary.dynamicLoading = true;
    if (facts.dynamicGlobalAccess) summary.dynamicGlobalAccess = true;
  };

  const visit = (node: P5Node) => {
    const tag = node.tagName?.toLowerCase();
    const attrs = new Map((node.attrs ?? []).map((a) => [a.name.toLowerCase(), a.value]));
    const line = node.sourceCodeLocation?.startLine ?? 1;
    if (tag) {
      for (const name of URL_ATTRS[tag] ?? []) {
        const ref = attrs.has(name) ? localRef(attrs.get(name)!) : null;
        if (ref && refs.size < MAX_LIST) refs.add(ref);
      }
      for (const candidate of (attrs.get("srcset") ?? "").split(",")) {
        const ref = localRef(candidate.trim().split(/\s+/)[0] ?? "");
        if (ref && refs.size < MAX_LIST) refs.add(ref);
      }
      // Event-handler attributes and javascript: URLs are code that runs in the page's global scope.
      for (const [name, value] of attrs) {
        const code = /^on[a-z]+$/.test(name) ? value : name === "href" && /^\s*javascript:/i.test(value) ? value.replace(/^\s*javascript:/i, "") : null;
        if (code === null || !code.trim()) continue;
        summary.eventHandlers++;
        const facts = scriptFacts(code);
        if (facts.parseOk) absorb(facts);
        else summary.unparsedInline++;
      }
    }
    if (tag === "script") {
      const type = (attrs.get("type") ?? "").trim().toLowerCase();
      if (JS_TYPES.has(type)) {
        const isModule = type === "module";
        const src = attrs.has("src") ? localRef(attrs.get("src")!) : null;
        if (src) {
          if (summary.scripts.length < MAX_LIST) summary.scripts.push({ src, module: isModule, line });
        } else if (!attrs.has("src")) {
          const textNode = (node.childNodes ?? []).find((c) => c.nodeName === "#text");
          const code = textNode?.value ?? "";
          if (code.trim()) {
            summary.inlineScripts++;
            const offset = (textNode?.sourceCodeLocation?.startLine ?? line) - 1;
            const facts = scriptFacts(code, isModule ? "inline.mjs" : "inline.js");
            if (!facts.parseOk) summary.unparsedInline++;
            else {
              absorb(facts);
              for (const imp of facts.imports) {
                if (summary.imports.length < MAX_IMPORTS) summary.imports.push({ ...imp, line: imp.line + offset });
                else summary.importsTruncated = true;
              }
              for (const d of facts.declarations) {
                if (summary.inlineDeclarations.length >= MAX_LIST) break;
                summary.inlineDeclarations.push({
                  name: d.name,
                  kind: d.kind,
                  startLine: d.startLine + offset,
                  endLine: d.endLine + offset,
                  localRefs: d.localRefs,
                  snippet: snippetOf(text, d.startLine + offset, d.endLine + offset),
                });
              }
            }
          }
        }
      }
    }
    if (tag === "link") {
      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      const href = attrs.has("href") ? localRef(attrs.get("href")!) : null;
      if (href && rel.includes("stylesheet") && summary.stylesheets.length < MAX_LIST) summary.stylesheets.push({ href, line });
      if (href && rel.includes("modulepreload") && summary.scripts.length < MAX_LIST) summary.scripts.push({ src: href, module: true, line });
    }
    if (tag === "style") {
      const css = (node.childNodes ?? []).find((c) => c.nodeName === "#text")?.value ?? "";
      for (const ref of cssRefs(css).refs) if (refs.size < MAX_LIST) refs.add(ref);
    }
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content); // <template>
  };
  visit(doc);
  summary.usedNames = [...used];
  summary.identifierStrings = [...strings];
  summary.pathRefs = [...refs];
  return summary;
}

// ---------------------------------------------------------------- CSS

function cssRefs(css: string): { ok: boolean; imports: { specifier: string; line: number }[]; refs: string[] } {
  const imports: { specifier: string; line: number }[] = [];
  const refs = new Set<string>();
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    return { ok: false, imports, refs: [] };
  }
  const urls = (value: string) => [...value.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)].map((m) => m[2]!);
  root.walkAtRules("import", (rule) => {
    const params = rule.params.trim();
    const quoted = /^(['"])([^'"]+)\1/.exec(params)?.[2];
    const target = quoted ?? urls(params)[0];
    const ref = target ? localRef(target) : null;
    if (ref) {
      imports.push({ specifier: ref, line: rule.source?.start?.line ?? 1 });
      refs.add(ref);
    }
  });
  root.walkDecls((decl) => {
    for (const u of urls(decl.value)) {
      const ref = localRef(u);
      if (ref && refs.size < MAX_LIST) refs.add(ref);
    }
  });
  return { ok: true, imports: imports.slice(0, MAX_LIST), refs: [...refs] };
}

/** Summary of a CSS stylesheet (postcss): what it imports and references. */
export function summarizeCss(path: string, text: string): CssSummary {
  const facts = cssRefs(text);
  return { type: "css", path, parseOk: facts.ok, imports: facts.imports, pathRefs: facts.refs, identifierStrings: [] };
}

export const isHtmlFile = (path: string) => /\.html?$/i.test(path);
export const isCssFile = (path: string) => /\.css$/i.test(path);
