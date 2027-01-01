// @vitest-environment node
import { describe, expect, it } from "vitest";
import { summarizeFile } from "@/domain/code-analysis/analyzers";
import { innerUnusedDeclarations } from "@/domain/code-analysis/compiler-unused";
import { analyzeRepository } from "@/domain/code-analysis/cross-file";
import { applyCodeEdits } from "@/domain/code-analysis/edits";
import { summarizeCss, summarizeHtml } from "@/domain/code-analysis/web";

const analyze = (files: Record<string, string>) => analyzeRepository({ summaries: Object.entries(files).map(([p, t]) => summarizeFile(p, t)), allPaths: Object.keys(files) });
type Result = ReturnType<typeof analyze>;
const find = (r: Result, kind: string, symbol: string | null, file?: string) => r.findings.find((f) => f.kind === kind && f.symbol === symbol && (!file || f.filePath === file));
const referenced = (r: Result, name: string) => r.referenced.find((x) => x.itemName === name);

const PAGE = [
  "<!doctype html>",
  "<html>",
  "<head>",
  '  <link rel="stylesheet" href="css/site.css">',
  '  <script src="js/config.js"></script>',
  "</head>",
  "<body>",
  '  <button onclick="openMenu()">Menu</button>',
  '  <a href="about.html">About</a>',
  '  <script src="js/app.js"></script>',
  "  <script>",
  "    window.addEventListener('load', () => formatDate(new Date()));",
  "    function legacyInit() {",
  "      return 1;",
  "    }",
  "  </script>",
  "</body>",
  "</html>",
  "",
].join("\n");

const SITE = {
  "index.html": PAGE,
  "about.html": "<html><body><p>About</p></body></html>",
  "js/config.js": "var CONFIG = { theme: 'dark' };\n",
  "js/app.js": [
    "function openMenu() {",
    "  document.body.dataset.theme = CONFIG.theme;",
    "}",
    "",
    "function formatDate(d) {",
    "  const unusedTemp = d.getTime();",
    "  return d.toISOString();",
    "}",
    "",
    "function unusedHelper() {",
    "  return 42;",
    "}",
    "",
  ].join("\n"),
  "css/site.css": '@import "base.css";\nbody { background: url("../img/bg.png"); }\n',
  "css/base.css": "* { box-sizing: border-box; }\n",
  "css/old.css": ".legacy { color: red; }\n",
};

describe("HTML and CSS parsing", () => {
  it("finds scripts, stylesheets, links, inline code and event handlers with real line numbers", () => {
    const s = summarizeHtml("index.html", PAGE);
    expect(s.scripts).toEqual([
      { src: "js/config.js", module: false, line: 5 },
      { src: "js/app.js", module: false, line: 10 },
    ]);
    expect(s.stylesheets).toEqual([{ href: "css/site.css", line: 4 }]);
    expect(s.pathRefs).toEqual(expect.arrayContaining(["css/site.css", "js/app.js", "about.html"]));
    expect(s).toMatchObject({ inlineScripts: 1, eventHandlers: 1, dynamicLoading: false, unparsedInline: 0 });
    expect(s.usedNames).toEqual(expect.arrayContaining(["openMenu", "formatDate"]));
    expect(s.inlineDeclarations).toEqual([expect.objectContaining({ name: "legacyInit", kind: "function", startLine: 13, endLine: 15, localRefs: 0 })]);
  });

  it("parses CSS imports and url() references with postcss", () => {
    expect(summarizeCss("css/site.css", SITE["css/site.css"])).toMatchObject({ parseOk: true, imports: [{ specifier: "base.css", line: 1 }], pathRefs: ["base.css", "../img/bg.png"] });
    expect(summarizeCss("bad.css", "a { color: red").parseOk).toBe(false);
  });
});

describe("cross-file analysis of a static site", () => {
  const r = analyze(SITE);

  it("treats scripts and stylesheets the pages load as used, including @import chains", () => {
    for (const file of ["js/app.js", "js/config.js", "css/site.css", "css/base.css"]) expect(find(r, "unused_file", null, file), file).toBeUndefined();
    expect(r.referenced).toContainEqual(expect.objectContaining({ itemType: "file", filePath: "css/base.css", referencedBy: ["css/site.css"] }));
  });

  it("follows globals across classic scripts, inline scripts and event-handler attributes", () => {
    expect(referenced(r, "openMenu")).toMatchObject({ filePath: "js/app.js", referencedBy: ["index.html"] }); // onclick="openMenu()"
    expect(referenced(r, "formatDate")).toMatchObject({ referencedBy: ["index.html"] }); // inline script
    expect(referenced(r, "CONFIG")).toMatchObject({ filePath: "js/config.js", referencedBy: ["js/app.js"] }); // another script on the page
    expect(find(r, "unused_declaration", "openMenu")).toBeUndefined();
  });

  it("reports a global nothing uses, with strong evidence and a safe deletion", () => {
    const helper = find(r, "unused_declaration", "unusedHelper")!;
    expect(helper).toMatchObject({ rule: "javascript.unused-global", evidence: "strong", actionable: true, usageStatus: "potentially_unused", startLine: 10, endLine: 12 });
    expect(helper.reasons[0]!.message).toMatch(/loaded by index\.html/);
    const edit = applyCodeEdits("js/app.js", SITE["js/app.js"], [{ findingId: "f1", action: "remove_declaration", symbol: "unusedHelper", startLine: 10, endLine: 12 }]);
    expect(edit.status).toBe("changed");
    expect(edit.updated).not.toContain("unusedHelper");
    expect(edit.updated).toContain("function formatDate");
  });

  it("reports unused locals inside functions from the TypeScript compiler, review-only", () => {
    expect(find(r, "unused_declaration", "unusedTemp")).toMatchObject({ rule: "javascript.unused-local-variable", usageStatus: "confirmed_unused", evidence: "strong", actionable: false, startLine: 6 });
  });

  it("reports unused inline-script declarations and unreferenced stylesheets as review-only", () => {
    expect(find(r, "unused_declaration", "legacyInit", "index.html")).toMatchObject({ language: "html", rule: "html.unused-inline-declaration", actionable: false, startLine: 13 });
    expect(find(r, "unused_file", null, "css/old.css")).toMatchObject({ language: "css", rule: "css.file-not-referenced", actionable: false, usageStatus: "potentially_unused" });
    expect(find(r, "unused_file", null, "about.html")).toBeUndefined(); // pages are entry points
    expect(r.stats.byLanguage).toMatchObject({ javascript: 2, html: 2, css: 3 });
    expect(r.limitations).toEqual([]);
  });
});

describe("uncertain cases stay for manual review", () => {
  it("doesn't trust globals when code reads them by a computed name", () => {
    const r = analyze({ ...SITE, "js/router.js": "function go(name) { return window[name](); }\ngo('x');\n", "index.html": PAGE.replace("</body>", '<script src="js/router.js"></script></body>') });
    expect(find(r, "unused_declaration", "unusedHelper")).toMatchObject({ actionable: false, evidence: "moderate", usageStatus: "potentially_unused" });
    expect(find(r, "unused_declaration", "unusedHelper")!.reviewOnlyReason).toMatch(/js\/router\.js read globals or run code by a computed name/);
    expect(r.limitations.join(" ")).toMatch(/read globals or run code by a computed name/);
  });

  it("treats string timers and names in strings as possible uses", () => {
    const timer = analyze({ ...SITE, "js/app.js": `${SITE["js/app.js"]}setTimeout("unusedHelper()", 10);\n` });
    expect(find(timer, "unused_declaration", "unusedHelper")).toMatchObject({ actionable: false });
    const named = analyze({ ...SITE, "js/config.js": "var CONFIG = { theme: 'dark', hook: 'unusedHelper' };\n" });
    expect(find(named, "unused_declaration", "unusedHelper")!.reviewOnlyReason).toMatch(/appears as a string/);
  });

  it("doesn't report globals of a script nothing loads (the file finding covers it)", () => {
    const r = analyze({ ...SITE, "js/orphan.js": "function lonely() { return 1; }\n" });
    expect(find(r, "unused_declaration", "lonely")).toBeUndefined();
    expect(find(r, "unused_file", null, "js/orphan.js")).toMatchObject({ actionable: false });
  });

  it("follows module scripts and inline module imports from pages", () => {
    const r = analyze({
      "index.html": '<script type="module" src="./main.js"></script><script type="module">import { boot } from "./boot.js"; boot();</script>',
      "main.js": 'import { used } from "./lib.js";\nimport { neverUsed } from "./lib.js";\nused();\n',
      "lib.js": "export function used() {}\nexport function neverUsed() {}\nexport function orphanExport() {}\n",
      "boot.js": "export function boot() {}\n",
    });
    expect(find(r, "unused_file", null, "main.js")).toBeUndefined();
    expect(find(r, "unused_file", null, "boot.js")).toBeUndefined();
    expect(find(r, "unused_export", "boot")).toBeUndefined();
    expect(find(r, "unused_import", "neverUsed")).toMatchObject({ actionable: true, usageStatus: "confirmed_unused" });
    expect(find(r, "unused_export", "orphanExport")).toMatchObject({ kind: "unused_export" });
  });
});

describe("compiler-based local analysis", () => {
  it("is scope-aware: closures and shadowing don't hide or invent results", () => {
    const code = [
      "export function outer() {",
      "  const kept = 1;",
      "  const dropped = compute();",
      "  return () => kept;",
      "}",
      "export function shadow(x) {",
      "  const x2 = x;",
      "  { const x2 = 3; return x2; }",
      "}",
      "function compute() { return 2; }",
      "",
    ].join("\n");
    const inner = innerUnusedDeclarations("a.js", code);
    expect(inner.map((i) => [i.name, i.startLine, i.sideEffects])).toEqual([
      ["dropped", 3, true],
      ["x2", 7, false],
    ]);
  });

  it("reports a variable that is written but never read, with the lines that still assign it", () => {
    const code = "document.addEventListener('DOMContentLoaded', () => {\n  let lastScroll = 0;\n  window.addEventListener('scroll', function () {\n    const current = window.pageYOffset;\n    lastScroll = current;\n  });\n});\n";
    expect(innerUnusedDeclarations("script.js", code)).toEqual([expect.objectContaining({ name: "lastScroll", startLine: 2, writes: [5] })]);
    const r = analyze({ "index.html": '<script src="script.js"></script>', "script.js": code });
    const finding = find(r, "unused_declaration", "lastScroll")!;
    expect(finding.reasons[0]!.message).toContain("it is still assigned on line 5");
    expect(finding.risks.join(" ")).toContain("Remove the assignment(s) on line 5");
  });
});
