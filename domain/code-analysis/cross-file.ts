import { analyzerOf, JS_CONVENTIONS, pythonModuleName, resolvePythonImport } from "@/domain/code-analysis/analyzers";
import { type CleanupAction, type CodeFindingKind, type EvidenceLevel } from "@/domain/code-analysis/kinds";
import { usageStatusFor, type IsReferenced, type UsageStatus } from "@/domain/code-analysis/status";
import { CODE_ANALYSIS_VERSION, isCodeAnalysisFile, type FileSummary, type ModuleSummary, type TextSummary } from "@/domain/code-analysis/summary";
import type { CssSummary, HtmlSummary } from "@/domain/code-analysis/web";
import { matchesAny } from "@/domain/detection/glob";

/**
 * Repository-wide unused-code analysis over per-file summaries produced by the
 * language analyzers (analyzers.ts). Imports are resolved across files per
 * language; every candidate is graded by evidence, and only strong evidence in
 * a language with automatic cleanup gets a proposed deletion (`actionable`).
 * Anything that could be reached in a way static analysis can't see (dynamic
 * loading, unresolved imports, framework conventions, package entry points,
 * names used in strings, files the scanner couldn't read) lowers the grade.
 */

export { CLEANUP_ACTIONS, CODE_FINDING_KINDS, type CleanupAction, type CodeFindingKind, type EvidenceLevel } from "@/domain/code-analysis/kinds";

/** @deprecated use JS_CONVENTIONS from analyzers.ts */
export const CONVENTION_ENTRY_GLOBS = JS_CONVENTIONS;

export interface CodeFindingDraft {
  /** Stable identity across scans (same kind, file and symbol). */
  identity: string;
  kind: CodeFindingKind;
  filePath: string;
  symbol: string | null;
  startLine: number;
  endLine: number;
  evidence: EvidenceLevel;
  confidence: number;
  /** A deletion may be proposed. False = review only. */
  actionable: boolean;
  proposedAction: CleanupAction;
  reviewOnlyReason: string | null;
  /** Why it looks unused (plain language). */
  reasons: { code: string; message: string }[];
  /** What could break if it were removed. */
  risks: string[];
  /** Related locations (other definitions, files that reference it). */
  related: { path: string; line: number | null; note: string }[];
  /** The code at the reported lines (redacted). */
  snippet: string;
  /** function / class / variable / type / interface / enum / default (null for imports, files, code blocks). */
  symbolKind?: string | null;
  /** What the analysis checked before reporting it. */
  checked?: string[];
  /** Deterministic risk of deleting it. */
  deletionRisk?: "low" | "medium" | "high";
  language?: string;
  /** The rule that produced it, e.g. "javascript.unused-import". */
  rule?: string;
  usageStatus?: UsageStatus;
  isReferenced?: IsReferenced;
  /** Why the result may be incomplete (specific to this finding). */
  limitations?: string[];
  /**
   * false: unused, backed by strong static evidence (no doubt the analysis knows of);
   * null: no recognized use, but the analysis can't rule one out (review only).
   * Findings are never true: used code is a ReferencedItem.
   */
  isUsed?: false | null;
  /** Recognized uses found (0 for unused kinds); null when not applicable (unreachable code, duplicates). */
  referenceCount?: number | null;
}

/** An item the analysis found referenced (retained): listed in the report, never a finding. */
export interface ReferencedItem {
  language: string;
  itemType: "file" | "function" | "variable" | "type";
  itemName: string;
  filePath: string;
  startLine: number | null;
  endLine: number | null;
  /** Files that import it, or "N reference(s) in this file". */
  referencedBy: string[];
  /** Recognized uses (importing files or references in its own file); null when used by convention or entry point. */
  referenceCount?: number | null;
  /** Always true: a ReferencedItem is used by supported static evidence. */
  isUsed?: true;
}

export interface CrossFileInput {
  summaries: readonly FileSummary[];
  /** Every file path on the branch (also files the scanner didn't read). */
  allPaths: readonly string[];
  /** The listing was incomplete (very large repository). */
  listingTruncated?: boolean;
}

export interface CrossFileResult {
  version: string;
  findings: CodeFindingDraft[];
  /** Referenced (retained) files, exported symbols and module-level declarations. */
  referenced: ReferencedItem[];
  stats: { modules: number; analysed: number; unresolvedAliases: number; dynamicLoadingFiles: number; byLanguage: Record<string, number> };
  /** Repository-wide reasons that weakened file and export findings. */
  limitations: string[];
}

/** Source files no analyzer reads but that can import code (templates, SFCs…). */
const UNANALYSED_SOURCE = /\.(vue|svelte|astro|mdx|marko|hbs|ejs|erb|php|twig|liquid|pug)$/i;

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const MAX_REFERENCED = 20_000;

function normalize(path: string): string {
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Resolves a literal file reference ("app.js", "./js/app.js", "../x.js", "/js/app.js?v=2") against the referencing file. */
export function resolveRelativePath(from: string, ref: string): string | null {
  const clean = ref.split(/[?#]/)[0]!.trim();
  if (!clean || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(clean)) return null; // URLs, protocol-relative
  const parts = (clean.startsWith("/") ? clean.slice(1) : `${dirname(from)}/${clean}`).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/") || null;
}

function stripExtension(p: string) {
  return p.replace(/\.(d\.)?[cm]?[jt]sx?$/i, "").replace(/\.py$/i, "");
}

/** JavaScript/TypeScript module resolution (relative paths, tsconfig aliases, .js → .ts). */
class JsResolver {
  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly aliases: { dir: string; baseUrl: string; paths: Record<string, string[]> }[],
  ) {}

  private probe(base: string): string | null {
    const candidates = [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
    if (/\.[cm]?js$/.test(base)) {
      const stem = base.replace(/\.([cm]?)js$/, "");
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
    }
    for (const c of candidates) {
      const n = normalize(c);
      if (this.files.has(n)) return n;
    }
    return null;
  }

  resolve(from: string, specifier: string): string | "external" | "unresolved" {
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      const base = specifier.startsWith("/") ? specifier.slice(1) : `${dirname(from)}/${specifier}`;
      return this.probe(base) ?? "unresolved";
    }
    for (const a of this.aliases) {
      for (const [pattern, targets] of Object.entries(a.paths)) {
        const star = pattern.indexOf("*");
        const prefix = star >= 0 ? pattern.slice(0, star) : pattern;
        const suffix = star >= 0 ? pattern.slice(star + 1) : "";
        const matches = star >= 0 ? specifier.startsWith(prefix) && specifier.endsWith(suffix) : specifier === pattern;
        if (!matches) continue;
        const middle = star >= 0 ? specifier.slice(prefix.length, specifier.length - suffix.length) : "";
        for (const t of targets) {
          const hit = this.probe(`${a.dir}/${a.baseUrl}/${t.replace("*", middle)}`);
          if (hit) return hit;
        }
        return "unresolved";
      }
      if (a.baseUrl && a.baseUrl !== ".") {
        const hit = this.probe(`${a.dir}/${a.baseUrl}/${specifier}`);
        if (hit) return hit;
      }
    }
    if (/^(@\/|~\/|#)/.test(specifier)) return "unresolved";
    return "external";
  }
}

/** Deterministic deletion risk from the kind and the strength of the evidence. */
export function deletionRiskFor(f: Pick<CodeFindingDraft, "kind" | "evidence" | "risks">): "low" | "medium" | "high" {
  if (f.evidence === "weak") return "high";
  switch (f.kind) {
    case "unused_import":
      return f.risks.length ? "medium" : "low";
    case "unused_declaration":
    case "unreachable_code":
      return f.evidence === "strong" ? "low" : "medium";
    case "unused_export":
    case "unused_file":
      return f.evidence === "strong" ? "medium" : "high";
    default:
      return "high";
  }
}

const finding = (d: Omit<CodeFindingDraft, "identity">): CodeFindingDraft => ({
  ...d,
  // Code blocks and locals inside functions can repeat within a file: their line is part of the identity.
  identity: `${d.kind}:${d.filePath}:${d.symbol ?? ""}:${d.kind === "unreachable_code" || d.rule?.endsWith(".unused-local-variable") ? d.startLine : ""}`,
});

const LANGUAGE_NAMES: Record<string, string> = { javascript: "JavaScript", typescript: "TypeScript", python: "Python", html: "HTML", css: "CSS" };

export function analyzeRepository(input: CrossFileInput): CrossFileResult {
  const modules = input.summaries.filter((s): s is ModuleSummary => s.type === "module");
  const texts = input.summaries.filter((s): s is TextSummary => s.type === "text");
  const htmls = input.summaries.filter((s): s is HtmlSummary => s.type === "html");
  const stylesheets = input.summaries.filter((s): s is CssSummary => s.type === "css");
  const fileSet = new Set(input.allPaths);
  const js = new JsResolver(
    fileSet,
    texts.filter((s) => !!s.aliases).map((s) => ({ dir: dirname(s.path), baseUrl: s.aliases!.baseUrl, paths: s.aliases!.paths })),
  );
  const isPython = (m: Pick<ModuleSummary, "language">) => m.language === "python";
  const resolve = (m: ModuleSummary, specifier: string) => (isPython(m) ? resolvePythonImport(m.path, specifier, fileSet) : js.resolve(m.path, specifier));
  const findings: CodeFindingDraft[] = [];
  const limitations: string[] = [];

  // ---- who imports what
  const importedNames = new Map<string, Set<string>>(); // target path → names ("*" = all)
  const importers = new Map<string, { path: string; line: number }[]>();
  // target path → name → files that import (and use) it
  const nameUsers = new Map<string, Map<string, Set<string>>>();
  // target path → name → files whose import of it is itself unused
  const unusedImporters = new Map<string, Map<string, Set<string>>>();
  const addTo = (map: Map<string, Map<string, Set<string>>>, target: string, name: string, from: string) => {
    const byName = map.get(target) ?? new Map<string, Set<string>>();
    byName.set(name, (byName.get(name) ?? new Set<string>()).add(from));
    map.set(target, byName);
  };
  const addImport = (target: string, names: readonly string[], from: string, line: number, unusedNames: ReadonlySet<string> = new Set()) => {
    const set = importedNames.get(target) ?? new Set<string>();
    for (const n of names) {
      // An import that is never used doesn't make the export used (it's reported on its own).
      if (unusedNames.has(n)) {
        addTo(unusedImporters, target, n, from);
        continue;
      }
      set.add(n);
      addTo(nameUsers, target, n, from);
    }
    importedNames.set(target, set);
    importers.set(target, [...(importers.get(target) ?? []), { path: from, line }]);
  };
  const usersOf = (target: string, name: string) => [...(nameUsers.get(target)?.get(name) ?? []), ...(nameUsers.get(target)?.get("*") ?? [])];
  let unresolvedJs = 0;
  let unresolvedPy = 0;
  for (const m of modules) {
    for (const imp of m.imports) {
      const target = resolve(m, imp.specifier);
      if (target === "unresolved") {
        if (isPython(m)) unresolvedPy++;
        else unresolvedJs++;
      } else if (target !== "external") {
        const unusedNames = new Set(m.unusedImports.filter((u) => u.specifier === imp.specifier).map((u) => u.imported));
        addImport(target, imp.kind === "export_all" ? ["*"] : imp.names, m.path, imp.line, unusedNames);
      }
      // Python: `from pkg import mod` may import a submodule.
      if (isPython(m)) {
        for (const n of imp.names) {
          if (n === "*") continue;
          const sub = resolvePythonImport(m.path, imp.specifier.endsWith(".") ? `${imp.specifier}${n}` : `${imp.specifier}.${n}`, fileSet);
          if (sub !== "external" && sub !== "unresolved" && sub !== target) addImport(sub, ["*"], m.path, imp.line);
        }
      }
    }
  }

  // Inline <script type="module"> imports count like any other import.
  for (const h of htmls) {
    for (const imp of h.imports) {
      const target = js.resolve(h.path, imp.specifier);
      if (target === "unresolved") unresolvedJs++;
      else if (target !== "external") addImport(target, imp.names, h.path, imp.line);
    }
  }

  // ---- references from strings and configuration (package.json, HTML <script src>, settings…)
  const allStrings = new Set<string>();
  const pathRefs: { from: string; ref: string }[] = [];
  for (const s of input.summaries) {
    for (const v of s.identifierStrings) allStrings.add(v);
    for (const r of s.pathRefs) pathRefs.push({ from: s.path, ref: r });
  }
  // Globs in configuration and code ("src/**/*.entity.ts"): tools and frameworks load every matching file.
  const globRefs: { from: string; glob: string }[] = [];
  for (const s of input.summaries) {
    if (/(^|\/)[tj]sconfig[^/]*\.json$/i.test(s.path)) continue; // compiler scope, not loading
    for (const g of (s as { globRefs?: string[] }).globRefs ?? []) if (isSpecificGlob(g)) globRefs.push({ from: s.path, glob: g });
  }
  const globHitFor = (path: string) => globRefs.find(({ from, glob }) => from !== path && globMatches(from, glob, path));
  const entryFiles = new Set<string>();
  let isLibrary = false;
  const unanalysedSourcesEarly = input.allPaths.filter((p) => UNANALYSED_SOURCE.test(p));
  const unreadModulesEarly = input.allPaths.filter((p) => isCodeAnalysisFile(p) && !input.summaries.some((s) => s.path === p));
  for (const t of texts) {
    if (!t.packageJson) continue;
    if (t.packageJson.isLibrary) isLibrary = true;
    for (const e of t.packageJson.entries) {
      const hit = js.resolve(t.path, e.startsWith(".") ? e : `./${e}`);
      if (hit !== "external" && hit !== "unresolved") entryFiles.add(hit);
    }
  }
  // ---- HTML pages are entry points: the scripts and stylesheets they load are used.
  const classicOnPages = new Map<string, string[]>(); // classic script → pages that load it
  const loadedByPage = new Map<string, string[]>(); // any file → pages that load it
  const addTo2 = (map: Map<string, string[]>, key: string, page: string) => map.set(key, [...new Set([...(map.get(key) ?? []), page])]);
  for (const h of htmls) {
    for (const s of h.scripts) {
      const target = resolveRelativePath(h.path, s.src);
      if (!target || !fileSet.has(target)) continue;
      addTo2(loadedByPage, target, h.path);
      if (s.module) entryFiles.add(target);
      else addTo2(classicOnPages, target, h.path);
    }
    for (const l of h.stylesheets) {
      const target = resolveRelativePath(h.path, l.href);
      if (target && fileSet.has(target)) addTo2(loadedByPage, target, h.path);
    }
  }
  // Classic scripts and inline code share one global scope: who uses each name.
  const globalUsers = new Map<string, Set<string>>();
  const addGlobalUser = (name: string, file: string) => globalUsers.set(name, (globalUsers.get(name) ?? new Set<string>()).add(file));
  for (const m of modules) for (const n of m.usedNames ?? []) addGlobalUser(n, m.path);
  for (const h of htmls) for (const n of h.usedNames) addGlobalUser(n, h.path);
  const dynamicGlobalFiles = [
    ...modules.filter((m) => m.parseOk && (m.dynamicGlobalAccess || (m.moduleKind === "script" && m.dynamicLoading))).map((m) => m.path),
    ...htmls.filter((h) => h.dynamicGlobalAccess || h.dynamicLoading).map((h) => h.path),
  ];
  const unparsedInline = htmls.reduce((n, h) => n + h.unparsedInline + (h.parseOk ? 0 : 1), 0);
  // Scripts that couldn't be parsed: the names they use are unknown.
  const unparsedScripts = modules.filter((m) => !m.parseOk && m.language !== "python").map((m) => m.path);
  const preprocessedStyles = input.allPaths.filter((p) => /\.(scss|sass|less|styl)$/i.test(p));
  /** Why a global (classic script or inline script) might still be used, despite no reference. */
  const globalDoubts = (name: string) =>
    [
      allStrings.has(name) ? `"${name}" appears as a string in the repository (possible access by name)` : null,
      dynamicGlobalFiles.length ? `${dynamicGlobalFiles.slice(0, 2).join(", ")} read globals or run code by a computed name` : null,
      unparsedInline ? "some inline scripts or event handlers couldn't be parsed" : null,
      unparsedScripts.length ? `${unparsedScripts.slice(0, 2).join(", ")} couldn't be parsed, so the names ${unparsedScripts.length === 1 ? "it uses are" : "they use are"} unknown` : null,
      unanalysedSourcesEarly.length ? "template files that can use it aren't analysed" : null,
      unreadModulesEarly.length ? "some source files weren't read" : null,
      input.listingTruncated ? "the file list was incomplete" : null,
    ].filter((x): x is string => !!x);

  /** A reference that resolves to exactly this file (e.g. <script src="js/app.js"> next to the HTML, or "/js/app.js"). */
  const exactPathRef = (m: ModuleSummary): { from: string; ref: string } | undefined =>
    pathRefs.find(({ from, ref }) => from !== m.path && resolveRelativePath(from, ref) === m.path);
  const referencedByPath = (m: ModuleSummary): { from: string; ref: string } | undefined => {
    const stem = stripExtension(m.path);
    const base = stem.split("/").pop()!;
    const dotted = isPython(m) ? pythonModuleName(m.path) : null;
    return pathRefs.find(({ from, ref }) => {
      if (from === m.path) return false;
      // Python: dotted module paths in settings/entry points ("app.tasks", "pkg.mod:func").
      if (dotted && (ref === dotted || ref.startsWith(`${dotted}.`) || dotted.endsWith(`.${ref}`))) return true;
      const resolved = js.resolve(from, ref.startsWith(".") || ref.startsWith("/") ? ref : `./${ref}`);
      if (resolved === m.path) return true;
      const refStem = stripExtension(ref.replace(/^\.{0,2}\//, ""));
      return refStem === stem || refStem.endsWith(`/${stem}`) || refStem === base;
    });
  };

  const dynamicFiles = modules.filter((m) => m.dynamicLoading).map((m) => m.path);
  const unanalysedSources = input.allPaths.filter((p) => UNANALYSED_SOURCE.test(p));
  const summarized = new Set(modules.map((m) => m.path));
  const unreadModules = input.allPaths.filter((p) => isCodeAnalysisFile(p) && !summarized.has(p));
  if (dynamicFiles.length) limitations.push(`${dynamicFiles.length} file(s) load code by computed name (import()/require() with a variable, importlib, eval, exec): files and exports can't be proven unused.`);
  if (unresolvedJs) limitations.push(`${unresolvedJs} JavaScript/TypeScript import(s) use path aliases that couldn't be resolved: some files may be imported in ways the analysis can't see.`);
  if (unresolvedPy) limitations.push(`${unresolvedPy} Python import(s) look local but couldn't be resolved: some modules may be imported in ways the analysis can't see.`);
  if (unanalysedSources.length) limitations.push(`${unanalysedSources.length} template/component file(s) (e.g. ${unanalysedSources[0]}) can import code but aren't analysed.`);
  if (unreadModules.length) limitations.push(`${unreadModules.length} source file(s) weren't read (excluded by settings, too large or unreadable): their imports are unknown.`);
  if (input.listingTruncated) limitations.push("GitHub returned only part of the file list: imports from missing files are unknown.");
  if (isLibrary) limitations.push("package.json publishes this repository as a package: its exports may be used by other projects.");
  // A file with more imports than the summary records: the missing ones could be the only users of other files.
  const truncatedImports = [...modules, ...htmls].filter((s) => s.importsTruncated).map((s) => s.path);
  if (truncatedImports.length) limitations.push(`${truncatedImports.length} file(s) (e.g. ${truncatedImports[0]}) import more modules than the analysis records: files and exports can't be proven unused.`);
  const repoWideDoubt = limitations.length > 0;
  // These only affect globals and stylesheets (not module imports/exports), so they don't weaken module evidence.
  if (dynamicGlobalFiles.length) limitations.push(`${dynamicGlobalFiles.length} file(s) read globals or run code by a computed name (window[name], eval, string timers): globals of classic scripts can't be proven unused.`);
  if (unparsedInline) limitations.push(`${unparsedInline} inline script(s), event handler(s) or page(s) couldn't be parsed: the names they use are unknown.`);
  if (preprocessedStyles.length) limitations.push(`${preprocessedStyles.length} Sass/Less/Stylus file(s) aren't parsed: stylesheets they import may look unreferenced.`);
  const parseFailures = modules.filter((m) => !m.parseOk).length;

  const referenced: ReferencedItem[] = [];
  const refer = (item: ReferencedItem) => {
    if (referenced.length < MAX_REFERENCED) referenced.push({ ...item, referenceCount: item.referenceCount ?? countOf(item.referencedBy), isUsed: true });
  };

  for (const m of modules) {
    if (!m.parseOk) continue;
    const analyzer = analyzerOf(m);
    const language = m.language ?? (/\.(tsx?|mts|cts)$/i.test(m.path) ? "typescript" : "javascript");
    const prefix = analyzer.id === "python" ? "python" : "javascript";
    const noAuto = analyzer.autoCleanup ? null : `Automatic cleanup isn't supported for ${LANGUAGE_NAMES[language] ?? language} yet: review it and change the code yourself.`;
    const isEntry = !!m.entry || entryFiles.has(m.path) || matchesAny(m.path, analyzer.conventions);
    const fileDynamic = m.dynamicLoading;
    const base = { language, snippet: "" };

    // ---- unused imports (file-local)
    for (const u of m.unusedImports) {
      const strong = !fileDynamic;
      const actionable = strong && !noAuto;
      findings.push(
        finding({
          ...base,
          kind: "unused_import",
          rule: `${prefix}.unused-import`,
          filePath: m.path,
          symbol: u.local,
          startLine: u.startLine,
          endLine: u.endLine,
          evidence: strong ? "strong" : "moderate",
          confidence: strong ? (u.typeOnly ? 0.98 : 0.95) : 0.6,
          actionable,
          proposedAction: actionable ? "remove_import" : "review_only",
          snippet: u.snippet,
          reviewOnlyReason: actionable ? null : (noAuto ?? "The file evaluates code dynamically (eval/exec), so the name could be used at run time."),
          reasons: [{ code: "NO_LOCAL_REFERENCES", message: `"${u.local}" is imported from "${u.specifier}" but never used in this file.` }],
          risks: u.typeOnly
            ? []
            : [`If "${u.specifier}" has side effects when loaded (registering plugins, polyfills, styles, monkey-patching), removing the import stops them from running.`],
          related: [],
          usageStatus: usageStatusFor({ kind: "unused_import", evidence: strong ? "strong" : "moderate", confirmable: strong }).usageStatus,
        }),
      );
    }

    // ---- unused module-level declarations (file-local)
    for (const l of m.unusedLocals) {
      if (l.scope === "global") continue; // classic-script globals: below, across the repository
      const usedInStrings = allStrings.has(l.name);
      const strong = !usedInStrings && !fileDynamic && (l.removable || !analyzer.autoCleanup);
      const actionable = strong && l.removable && !noAuto;
      findings.push(
        finding({
          ...base,
          kind: "unused_declaration",
          rule: `${prefix}.unused-module-declaration`,
          filePath: m.path,
          symbol: l.name,
          startLine: l.startLine,
          endLine: l.endLine,
          evidence: strong ? "strong" : "moderate",
          confidence: strong ? 0.92 : 0.6,
          actionable,
          proposedAction: actionable ? "remove_declaration" : "review_only",
          snippet: l.snippet,
          reviewOnlyReason: actionable
            ? null
            : usedInStrings
              ? `"${l.name}" appears as a string elsewhere in the repository (possible access by name).`
              : fileDynamic
                ? "The file evaluates code dynamically, so the name could be used at run time."
                : (noAuto ?? `Not removed automatically: ${l.reason ?? "unknown side effects"}.`),
          reasons: [{ code: "NO_REFERENCES", message: `The ${l.kind} "${l.name}" is private to its module and nothing in the module refers to it.` }],
          risks: strong ? [] : ["Deleting it could change behaviour if its initializer has side effects or it is accessed by name."],
          related: [],
          usageStatus: usageStatusFor({ kind: "unused_declaration", evidence: strong ? "strong" : "moderate", confirmable: strong }).usageStatus,
        }),
      );
    }

    // ---- globals of classic scripts (shared scope across the page's scripts and inline code)
    if (m.moduleKind === "script") {
      const pages = classicOnPages.get(m.path) ?? [];
      const loaded = pages.length > 0 || (importers.get(m.path) ?? []).length > 0;
      for (const l of m.unusedLocals) {
        if (l.scope !== "global") continue;
        const users = [...(globalUsers.get(l.name) ?? [])].filter((u) => u !== m.path);
        if (users.length) {
          refer({ language, itemType: itemTypeOf(l.kind), itemName: l.name, filePath: m.path, startLine: l.startLine, endLine: l.endLine, referencedBy: users.slice(0, 10) });
          continue;
        }
        if (!loaded) continue; // nothing loads this script: the unused-file finding covers it
        const doubts = globalDoubts(l.name);
        const strong = doubts.length === 0 && (l.removable || !analyzer.autoCleanup);
        const actionable = strong && l.removable && !noAuto;
        findings.push(
          finding({
            ...base,
            kind: "unused_declaration",
            rule: "javascript.unused-global",
            filePath: m.path,
            symbol: l.name,
            startLine: l.startLine,
            endLine: l.endLine,
            evidence: strong ? "strong" : doubts.length > 1 ? "weak" : "moderate",
            confidence: strong ? 0.85 : doubts.length > 1 ? 0.4 : 0.6,
            actionable,
            proposedAction: actionable ? "remove_declaration" : "review_only",
            snippet: l.snippet,
            reviewOnlyReason: actionable ? null : doubts.length ? `Review only: ${doubts.join("; ")}.` : (noAuto ?? `Not removed automatically: ${l.reason ?? "unknown side effects"}.`),
            reasons: [
              {
                code: "NO_GLOBAL_REFERENCES",
                message: `"${l.name}" is a global of a classic script${pages.length ? ` loaded by ${pages.slice(0, 3).join(", ")}` : ""}, and no script, inline script or event-handler attribute in the repository uses it.`,
              },
            ],
            risks: ["Globals of classic scripts can also be called from outside the repository (another site embedding the script, a browser extension, the console)."],
            related: pages.slice(0, 5).map((p) => ({ path: p, line: null, note: "loads this script" })),
            usageStatus: "potentially_unused",
            symbolKind: l.kind,
            checked: [
              "Parsed the script with the TypeScript parser (nothing was executed).",
              `Searched every script, inline <script> and event-handler attribute (${htmls.length} HTML page(s)) for a use of the name: classic scripts share one global scope.`,
              "Checked for globals read by a computed name (window[name], eval, string timers).",
            ],
          }),
        );
      }
    }

    // ---- unused declarations inside functions (TypeScript compiler, noUnusedLocals)
    for (const u of m.innerUnused ?? []) {
      const why = u.sideEffects ? "its initializer may have side effects" : u.shared ? "it shares a statement or destructuring pattern with other names" : null;
      findings.push(
        finding({
          ...base,
          kind: "unused_declaration",
          rule: `${prefix}.unused-local-variable`,
          filePath: m.path,
          symbol: u.name,
          startLine: u.startLine,
          endLine: u.endLine,
          evidence: fileDynamic ? "moderate" : "strong",
          confidence: fileDynamic ? 0.6 : 0.95,
          actionable: false,
          proposedAction: "review_only",
          snippet: u.snippet,
          reviewOnlyReason: `Review only: declarations inside functions aren't deleted automatically${why ? `, and ${why}` : ""}${fileDynamic ? "; the file evaluates code dynamically (eval can read local variables)" : ""}. Remove it by hand after review.`,
          reasons: [
            {
              code: "COMPILER_UNUSED_LOCAL",
              message: `The TypeScript compiler (noUnusedLocals) reports that ${u.kind} "${u.name}" in ${u.container} is declared but its value is never read${u.writes?.length ? ` (it is still assigned on line ${u.writes.join(", ")})` : ""}.`,
            },
          ],
          risks: [
            ...(u.sideEffects ? ["Deleting the whole statement would also remove its side effects (calls, assignments): keep the expression if they matter."] : []),
            ...(u.writes?.length ? [`Remove the assignment(s) on line ${u.writes.join(", ")} together with the declaration, or the code won't run (assigning an undeclared variable).`] : []),
          ],
          related: [],
          usageStatus: fileDynamic ? "potentially_unused" : "confirmed_unused",
          symbolKind: u.kind,
          checked: [
            "Parsed the file with the TypeScript parser (nothing was executed).",
            "Ran the TypeScript compiler's noUnusedLocals check on the file (scope-aware: closures and shadowing are handled).",
          ],
        }),
      );
    }

    // ---- unreachable code (file-local)
    for (const u of m.unreachable) {
      const actionable = u.removable && !noAuto;
      findings.push(
        finding({
          ...base,
          kind: "unreachable_code",
          rule: `${prefix}.unreachable-after-exit`,
          filePath: m.path,
          symbol: null,
          startLine: u.startLine,
          endLine: u.endLine,
          evidence: u.removable || !analyzer.autoCleanup ? "strong" : "moderate",
          confidence: u.removable || !analyzer.autoCleanup ? 0.9 : 0.6,
          actionable,
          proposedAction: actionable ? "remove_unreachable" : "review_only",
          snippet: u.snippet,
          reviewOnlyReason: actionable ? null : (noAuto ?? `Not removed automatically: ${u.detail}.`),
          reasons: [{ code: u.kind === "after_exit" ? "AFTER_EXIT" : "CONSTANT_CONDITION", message: `This code can never run: it ${u.detail}.` }],
          risks: [],
          related: [],
        }),
      );
    }

    // ---- exports nobody imports (cross-file)
    const names = importedNames.get(m.path);
    const wholeModuleUsed = !!names?.has("*") || m.wholeModuleExport;
    for (const e of m.exports) {
      if (e.name === "default" || wholeModuleUsed || names?.has(e.name)) {
        if (e.name !== "default") {
          const users = [...new Set(m.wholeModuleExport ? (importers.get(m.path) ?? []).map((i) => i.path) : usersOf(m.path, e.name))];
          refer({ language, itemType: itemTypeOf(e.kind), itemName: e.name, filePath: m.path, startLine: e.startLine, endLine: e.endLine, referencedBy: users.slice(0, 10) });
        }
        continue;
      }
      // Python has no export keyword: a public name its own module uses is simply used.
      if (e.referencedLocally && isPython(m)) {
        refer({ language, itemType: itemTypeOf(e.kind), itemName: e.name, filePath: m.path, startLine: e.startLine, endLine: e.endLine, referencedBy: [localUse(m, e.name)] });
        continue;
      }
      const usedInStrings = allStrings.has(e.name);
      const unusedBy = [...(unusedImporters.get(m.path)?.get(e.name) ?? [])];
      const globHit = globHitFor(m.path);
      const doubts = [
        isEntry ? "the file is an entry point or follows a framework naming convention" : null,
        m.decorated?.includes(e.name) ? `"${e.name}" has decorators: a framework may register it by reflection or dependency injection` : null,
        globHit ? `${globHit.from} loads files matching "${globHit.glob}"` : null,
        // Deleting the export before that import would break the importing file.
        unusedBy.length ? `${unusedBy.slice(0, 3).join(", ")} still import${unusedBy.length === 1 ? "s" : ""} it without using it (remove that import first)` : null,
        usedInStrings ? `"${e.name}" appears as a string in the repository` : null,
        repoWideDoubt ? "the repository has references the analysis can't follow (see scan limitations)" : null,
      ].filter((x): x is string => !!x);
      const deletable = e.inline && e.removable && !e.referencedLocally && doubts.length === 0 && !noAuto;
      const evidence: EvidenceLevel = doubts.length ? "weak" : deletable ? "strong" : "moderate";
      if (e.referencedLocally) refer({ language, itemType: itemTypeOf(e.kind), itemName: e.name, filePath: m.path, startLine: e.startLine, endLine: e.endLine, referencedBy: [localUse(m, e.name)] });
      findings.push(
        finding({
          ...base,
          kind: "unused_export",
          rule: `${prefix}.export-not-imported`,
          filePath: m.path,
          symbol: e.name,
          startLine: e.startLine,
          endLine: e.endLine,
          evidence,
          confidence: deletable ? 0.85 : doubts.length ? 0.4 : 0.6,
          actionable: deletable,
          proposedAction: deletable ? "remove_declaration" : "review_only",
          snippet: e.snippet,
          reviewOnlyReason: deletable
            ? null
            : doubts.length
              ? `Review only: ${doubts.join("; ")}.`
              : e.referencedLocally
                ? "Used inside its own file; only the export is unused, so nothing is deleted."
                : (noAuto ?? "Not removed automatically: its declaration may have side effects or is exported in a list."),
          reasons: [
            unusedBy.length
              ? { code: "IMPORTED_BUT_UNUSED", message: `"${e.name}" is only imported by file(s) that never use it: ${unusedBy.slice(0, 3).join(", ")}.` }
              : { code: "NOT_IMPORTED", message: `No file in the repository imports "${e.name}" from ${m.path}.` },
          ],
          risks: [
            "Code outside this repository (another service, a published package, a script) might import it.",
            ...(e.kind === "type" || e.kind === "interface" ? [] : ["Tests or tools that load it by name would break."]),
          ],
          related: [
            ...unusedBy.slice(0, 5).map((path) => ({ path, line: null, note: "imports it but never uses it" })),
            ...(globHit ? [{ path: globHit.from, line: null, note: `loads files matching "${globHit.glob}"` }] : []),
          ],
        }),
      );
    }

    // ---- module-level declarations used in their own file (retained)
    for (const d of m.declarations ?? []) {
      if (!d.exported && d.localRefs > 0) refer({ language, itemType: itemTypeOf(d.kind), itemName: d.name, filePath: m.path, startLine: d.startLine, endLine: d.endLine, referencedBy: [`${d.localRefs} reference(s) in this file`] });
    }

    // ---- files nothing imports (cross-file)
    const fileImporters = importers.get(m.path) ?? [];
    const loadedBy = fileImporters.length || isEntry ? undefined : exactPathRef(m);
    if (fileImporters.length || isEntry || loadedBy) {
      const referencedBy = fileImporters.length
        ? [...new Set(fileImporters.map((i) => i.path))].slice(0, 10)
        : loadedBy
          ? [`${loadedBy.from} (loads "${loadedBy.ref}")`]
          : ["entry point or framework convention"];
      refer({ language, itemType: "file", itemName: m.path.split("/").pop()!, filePath: m.path, startLine: null, endLine: null, referencedBy });
    } else {
      const pathRef = referencedByPath(m);
      const globHit = globHitFor(m.path);
      const doubts = [
        pathRef ? `${pathRef.from} mentions "${pathRef.ref}"` : null,
        globHit ? `${globHit.from} loads files matching "${globHit.glob}"` : null,
        m.decorated?.length ? `it declares decorated ${m.decorated.slice(0, 3).join(", ")} (frameworks can register them by reflection or dependency injection)` : null,
        dynamicFiles.length ? "some files load code by computed name" : null,
        (isPython(m) ? unresolvedPy : unresolvedJs) ? "some imports couldn't be resolved" : null,
        unanalysedSources.length ? "template/component files that can import it aren't analysed" : null,
        unreadModules.length ? "some source files weren't read" : null,
        input.listingTruncated ? "the file list was incomplete" : null,
        truncatedImports.length ? "some files import more modules than the analysis records" : null,
        m.moduleKind === "script" ? "it is a plain script (it may be loaded by a <script> tag or a tool)" : null,
      ].filter((x): x is string => !!x);
      const deletable = doubts.length === 0 && !noAuto;
      const evidence: EvidenceLevel = doubts.length > 1 ? "weak" : doubts.length ? "moderate" : "strong";
      findings.push(
        finding({
          ...base,
          kind: "unused_file",
          rule: `${prefix}.file-not-imported`,
          filePath: m.path,
          symbol: null,
          startLine: 1,
          endLine: 1,
          evidence,
          confidence: evidence === "strong" ? 0.8 : evidence === "weak" ? 0.35 : 0.55,
          actionable: deletable,
          proposedAction: deletable ? "delete_file" : "review_only",
          snippet: m.head,
          reviewOnlyReason: deletable ? null : doubts.length ? `Review only: ${doubts.join("; ")}.` : noAuto,
          reasons: [
            { code: "NO_IMPORTERS", message: isPython(m) ? "No other module imports it (import, from … import, or submodule import)." : "No other file imports, requires or re-exports it." },
            { code: "NOT_AN_ENTRY_POINT", message: "It isn't an entry point (package.json, __main__ guard) and doesn't match a framework, tooling or test naming convention." },
            ...(pathRef ? [] : [{ code: "NOT_REFERENCED_BY_NAME", message: "Its path or module name isn't mentioned in configuration, HTML or code strings." }]),
          ],
          risks: [
            "A build tool, deployment script or external service configured outside this repository might still load it.",
            "Files only this file imports may become unused too (they are reported after the next scan).",
          ],
          related: [
            ...(pathRef ? [{ path: pathRef.from, line: null, note: `mentions "${pathRef.ref}"` }] : []),
            ...(globHit ? [{ path: globHit.from, line: null, note: `loads files matching "${globHit.glob}"` }] : []),
          ],
        }),
      );
    }
  }

  // ---- inline <script> declarations in HTML pages (review only: HTML isn't edited automatically)
  for (const h of htmls) {
    if (!h.parseOk) continue;
    for (const d of h.inlineDeclarations) {
      if (d.localRefs > 0) {
        refer({ language: "html", itemType: itemTypeOf(d.kind), itemName: d.name, filePath: h.path, startLine: d.startLine, endLine: d.endLine, referencedBy: [`${d.localRefs} reference(s) in its inline script`] });
        continue;
      }
      const users = [...(globalUsers.get(d.name) ?? [])];
      if (users.length) {
        refer({ language: "html", itemType: itemTypeOf(d.kind), itemName: d.name, filePath: h.path, startLine: d.startLine, endLine: d.endLine, referencedBy: users.slice(0, 10) });
        continue;
      }
      const doubts = globalDoubts(d.name);
      const strong = doubts.length === 0;
      findings.push(
        finding({
          language: "html",
          kind: "unused_declaration",
          rule: "html.unused-inline-declaration",
          filePath: h.path,
          symbol: d.name,
          startLine: d.startLine,
          endLine: d.endLine,
          evidence: strong ? "strong" : doubts.length > 1 ? "weak" : "moderate",
          confidence: strong ? 0.8 : 0.5,
          actionable: false,
          proposedAction: "review_only",
          snippet: d.snippet,
          reviewOnlyReason: `Review only: inline scripts in HTML aren't edited automatically${doubts.length ? `; ${doubts.join("; ")}` : ""}.`,
          reasons: [{ code: "NO_GLOBAL_REFERENCES", message: `The ${d.kind} "${d.name}" in an inline <script> of ${h.path} isn't used by that script, other inline scripts, event-handler attributes or any script in the repository.` }],
          risks: ["Inline-script globals can also be called from outside the repository (the console, another frame)."],
          related: [],
          usageStatus: "potentially_unused",
          symbolKind: d.kind,
          checked: ["Parsed the page with an HTML parser and its inline scripts and event handlers with the TypeScript parser.", "Searched every script and page in the repository for a use of the name."],
        }),
      );
    }
  }

  // ---- stylesheets nothing references (review only)
  for (const c of stylesheets) {
    const pages = loadedByPage.get(c.path) ?? [];
    const cssImporters = stylesheets.filter((o) => o.path !== c.path && o.imports.some((i) => resolveRelativePath(o.path, i.specifier) === c.path)).map((o) => o.path);
    const codeImporters = [...modules, ...htmls].filter((m) => m.imports.some((i) => /^\.{1,2}\//.test(i.specifier) && resolveRelativePath(m.path, i.specifier) === c.path)).map((m) => m.path);
    const exact = pathRefs.find(({ from, ref }) => from !== c.path && resolveRelativePath(from, ref) === c.path);
    const users = [...new Set([...pages, ...cssImporters, ...codeImporters, ...(exact ? [exact.from] : [])])];
    if (users.length) {
      refer({ language: "css", itemType: "file", itemName: c.path.split("/").pop()!, filePath: c.path, startLine: null, endLine: null, referencedBy: users.slice(0, 10) });
      continue;
    }
    const name = c.path.split("/").pop()!;
    const mentioned = pathRefs.find(({ from, ref }) => from !== c.path && ref.split("/").pop() === name);
    const doubts = [
      mentioned ? `${mentioned.from} mentions "${mentioned.ref}"` : null,
      unanalysedSourcesEarly.length ? "template/component files that can load it aren't analysed" : null,
      preprocessedStyles.length ? "Sass/Less files that can import it aren't parsed" : null,
      unreadModulesEarly.length ? "some source files weren't read" : null,
      input.listingTruncated ? "the file list was incomplete" : null,
    ].filter((x): x is string => !!x);
    findings.push(
      finding({
        language: "css",
        kind: "unused_file",
        rule: "css.file-not-referenced",
        filePath: c.path,
        symbol: null,
        startLine: 1,
        endLine: 1,
        evidence: doubts.length > 1 ? "weak" : "moderate",
        confidence: doubts.length > 1 ? 0.35 : 0.55,
        actionable: false,
        proposedAction: "review_only",
        snippet: "",
        reviewOnlyReason: `Review only: stylesheets can be loaded by build tools or other sites${doubts.length ? `; ${doubts.join("; ")}` : ""}.`,
        reasons: [{ code: "NOT_REFERENCED", message: "No HTML page links it, no stylesheet @imports it, and no script imports or names its path." }],
        risks: ["A build tool, server template or another site might load it by URL."],
        related: mentioned ? [{ path: mentioned.from, line: null, note: `mentions "${mentioned.ref}"` }] : [],
        checked: ["Parsed every HTML page (parse5) and stylesheet (postcss), and resolved <link rel=stylesheet>, @import and script imports of CSS files."],
      }),
    );
  }

  // ---- duplicate function bodies (review only)
  const byHash = new Map<string, { path: string; name: string; startLine: number; endLine: number; snippet: string; language: string }[]>();
  for (const m of modules) for (const f of m.fingerprints) byHash.set(f.hash, [...(byHash.get(f.hash) ?? []), { path: m.path, language: m.language ?? "javascript", ...f }]);
  for (const group of byHash.values()) {
    if (group.length < 2) continue;
    const [first, ...rest] = group;
    for (const dup of rest) {
      findings.push(
        finding({
          kind: "duplicate_definition",
          rule: "javascript.duplicate-function-body",
          language: dup.language,
          filePath: dup.path,
          symbol: dup.name,
          startLine: dup.startLine,
          endLine: dup.endLine,
          evidence: "moderate",
          confidence: 0.5,
          actionable: false,
          proposedAction: "review_only",
          snippet: dup.snippet,
          reviewOnlyReason: "Duplicates are never removed automatically: choose which copy to keep and update callers.",
          reasons: [{ code: "IDENTICAL_BODY", message: `"${dup.name}" has the same body as "${first!.name}" in ${first!.path}:${first!.startLine}.` }],
          risks: ["Both copies may be called; merging them means updating every caller."],
          related: [{ path: first!.path, line: first!.startLine, note: `identical to ${first!.name}` }],
        }),
      );
    }
  }

  // What each finding's evidence rests on, in plain words (shown to people and to the AI).
  const symbolKinds = new Map<string, string>();
  for (const m of modules) {
    for (const d of m.declarations ?? []) symbolKinds.set(`${m.path}#${d.name}`, d.kind);
    for (const l of m.unusedLocals) symbolKinds.set(`${m.path}#${l.name}`, l.kind);
    for (const e of m.exports) symbolKinds.set(`${m.path}#${e.name}`, e.kind);
    for (const fp of m.fingerprints) symbolKinds.set(`${m.path}#${fp.name}`, "function");
  }
  const byLanguage: Record<string, number> = {};
  for (const m of modules) if (m.parseOk) byLanguage[m.language ?? "javascript"] = (byLanguage[m.language ?? "javascript"] ?? 0) + 1;
  for (const w of [...htmls, ...stylesheets]) if (w.parseOk) byLanguage[w.type] = (byLanguage[w.type] ?? 0) + 1;
  const webParseFailures = [...htmls, ...stylesheets].filter((w) => !w.parseOk).length;
  const parsed = `Parsed ${Object.entries(byLanguage).map(([l, n]) => `${n} ${LANGUAGE_NAMES[l] ?? l}`).join(", ") || "0"} file(s) at the scanned commit (nothing was executed).`;
  const resolution = "Resolved imports across files (JavaScript/TypeScript: relative paths, tsconfig aliases, require(), literal import(); Python: absolute, relative and submodule imports).";
  const strings = `Searched string literals in ${input.summaries.length} file(s), including ${texts.length} configuration/HTML file(s), for the name, path or module name.`;
  const conventions = "Checked package entry points, __main__ guards and framework, tooling and test naming conventions.";
  const CHECKS: Record<CodeFindingKind, string[]> = {
    unused_import: [parsed, "Searched the module for every use of the imported name (including types, JSX, string annotations and __all__)."],
    unused_declaration: [parsed, "Searched the module for every reference to the name.", "Checked that it isn't exported or public.", strings],
    unused_export: [parsed, resolution, "Checked namespace imports, re-exports and whole-module imports of the file.", conventions, strings],
    unused_file: [parsed, resolution, conventions, strings],
    unreachable_code: [parsed, "Followed control flow inside the enclosing block (return, throw/raise, break, continue, if (false))."],
    duplicate_definition: [parsed, "Compared function bodies across files, ignoring whitespace and comments."],
  };
  const enriched = findings.map((f) => {
    const crossFile = f.kind === "unused_file" || f.kind === "unused_export";
    const status = usageStatusFor({ kind: f.kind, evidence: f.evidence, confirmable: f.usageStatus === "confirmed_unused" });
    return {
      ...f,
      symbolKind: f.symbolKind ?? (f.symbol && f.kind !== "unused_import" ? (symbolKinds.get(`${f.filePath}#${f.symbol}`) ?? null) : null),
      checked: [...(f.checked?.length ? f.checked : CHECKS[f.kind]), ...(crossFile ? limitations.map((l) => `Limitation: ${l}`) : [])].slice(0, 12),
      deletionRisk: deletionRiskFor(f),
      usageStatus: status.usageStatus,
      isReferenced: status.isReferenced,
      // Unused only on strong evidence; anything weaker stays undecided (never "used" by assumption either).
      isUsed: f.evidence === "strong" && f.kind !== "duplicate_definition" ? (false as const) : null,
      referenceCount: COUNTED_KINDS.has(f.kind) ? 0 : null,
      limitations: [
        ...(f.reviewOnlyReason ? [f.reviewOnlyReason] : []),
        "A missing reference inside this repository isn't proof that the code never runs (dynamic loading, reflection, external callers).",
        ...(crossFile ? limitations : []),
      ].slice(0, 10),
    };
  });

  return {
    version: CODE_ANALYSIS_VERSION,
    findings: enriched,
    referenced,
    stats: {
      modules: modules.length + htmls.length + stylesheets.length,
      analysed: modules.length - parseFailures + htmls.length + stylesheets.length - webParseFailures,
      unresolvedAliases: unresolvedJs + unresolvedPy,
      dynamicLoadingFiles: dynamicFiles.length,
      byLanguage,
    },
    limitations,
  };
}

/** Kinds whose finding means "no recognized use was found" (count 0). */
const COUNTED_KINDS: ReadonlySet<CodeFindingKind> = new Set(["unused_import", "unused_declaration", "unused_export", "unused_file"]);

/** Recognized uses from a referencedBy list: "N reference(s) in this file" → N, file lists → their length, conventions → unknown. */
function countOf(referencedBy: readonly string[]): number | null {
  const local = /^(\d+) reference\(s\)/.exec(referencedBy[0] ?? "");
  if (local) return Number(local[1]);
  if (referencedBy.length === 1 && /entry point|framework convention|used inside its own file/.test(referencedBy[0]!)) return null;
  return referencedBy.length;
}

const SOURCE_EXTENSIONS = "{js,jsx,mjs,cjs,ts,tsx,mts,cts}";

/** Source roots: a glob over one of them ("src/**", "src/*.ts") only scopes a tool (lint, compile, Tailwind). */
const SOURCE_ROOTS = new Set(["", ".", "src", "lib", "app", "source", "packages", "apps"]);

/**
 * Whether a glob singles out files a framework or tool loads ("src/**\/*.entity.ts",
 * "src/migrations/*.ts") rather than scoping a whole tree ("src/**\/*", "**\/*.{ts,tsx}").
 * Only such globs count as references to the files they match.
 */
export function isSpecificGlob(glob: string): boolean {
  const clean = glob.replace(/^!/, "").replace(/^\.?\//, "");
  if (glob.startsWith("!")) return false; // exclusions don't load anything
  const parts = clean.split("/");
  const last = parts.pop()!;
  // A literal name part beyond wildcards and extensions: "*.entity.ts", "user.*.js", "*Controller.ts".
  const nameText = last.replace(/\{[^}]*\}/g, "").replace(/\.(?:[cm]?[jt]sx?|json|\*)$/i, "").replace(/[*?.]/g, "");
  if (nameText.length > 0) return true;
  const dir = parts.join("/");
  return !dir.includes("*") && !SOURCE_ROOTS.has(dir);
}

/**
 * Whether a glob string found in `from` matches `path`. Globs are tried from the
 * repository root and from the referencing file's folder; compiled-output
 * globs ("dist/**\/*.entity.js") also match the TypeScript sources by file name.
 */
export function globMatches(from: string, glob: string, path: string): boolean {
  const clean = glob.replace(/^\.\//, "").replace(/^\//, "");
  const anyExt = (g: string) => g.replace(/\.(?:[cm]?[jt]sx?)$/i, `.${SOURCE_EXTENSIONS}`);
  const dir = dirname(from);
  const candidates = [clean, dir ? `${dir}/${clean}` : clean].map((g) => normalize(g));
  if (candidates.some((g) => matchesAny(path, [g, anyExt(g)]))) return true;
  const last = clean.split("/").pop()!;
  // "dist/**/*.entity.js" → "*.entity.{js,ts…}" against the file name (sources compile to dist).
  return last.includes("*") && last.includes(".") && last !== "*.*" && !/^\*\.(?:[cm]?[jt]sx?|json)$/i.test(last) && clean.includes("**") && matchesAny(path.split("/").pop()!, [anyExt(last)]);
}

/** "N reference(s) in this file" when the module recorded the count, else a plain note. */
function localUse(m: ModuleSummary, name: string): string {
  const n = m.declarations?.find((d) => d.name === name)?.localRefs;
  return n ? `${n} reference(s) in this file` : "used inside its own file";
}

function itemTypeOf(kind: string): ReferencedItem["itemType"] {
  if (kind === "function" || kind === "class" || kind === "default") return "function";
  if (kind === "type" || kind === "interface") return "type";
  return "variable";
}
