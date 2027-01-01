// @vitest-environment node
import { describe, expect, it } from "vitest";
import { analyzeRepository, type CodeFindingDraft } from "@/domain/code-analysis/cross-file";
import { applyCodeEdits } from "@/domain/code-analysis/edits";
import { summarizeFile } from "@/domain/code-analysis/analyzers";
import { summarizeModule } from "@/domain/code-analysis/summary";

/** Runs the analysis on an in-memory repository (every file is read). */
function analyze(files: Record<string, string>) {
  const summaries = Object.entries(files).map(([p, t]) => summarizeFile(p, t));
  return analyzeRepository({ summaries, allPaths: Object.keys(files) });
}
const find = (r: { findings: CodeFindingDraft[] }, kind: string, symbol?: string | null, file?: string) =>
  r.findings.find((f) => f.kind === kind && (symbol === undefined || f.symbol === symbol) && (file === undefined || f.filePath === file));

const APP = {
  "package.json": JSON.stringify({ name: "shop", private: true, scripts: { start: "node src/index.js" } }),
  "src/index.ts": ['import { formatPrice } from "./money";', 'import { log } from "./log";', 'console.log(formatPrice(5));', ""].join("\n"),
  "src/money.ts": [
    'import { round, floor } from "./math";',
    'import type { Currency } from "./types";',
    "",
    "/** Formats a price. */",
    "export function formatPrice(n: number) {",
    "  return `$${round(n)}`;",
    "}",
    "",
    "/** Old helper, no longer used. */",
    "function legacyFormat(n: number) {",
    "  return String(n);",
    "}",
    "",
    "const TAX_RATE = 0.2;",
    "const started = Date.now();",
    "",
    "export const unusedExport = (n: number) => n * 2;",
    "",
    "export function check(n: number) {",
    "  if (n > 0) {",
    "    return true;",
    "    console.log('never');",
    "  }",
    "  if (false) {",
    "    console.log('disabled');",
    "  }",
    "  return false;",
    "}",
    "",
  ].join("\n"),
  "src/math.ts": "export const round = (n: number) => Math.round(n);\nexport const floor = (n: number) => Math.floor(n);\n",
  "src/types.ts": "export type Currency = 'EUR' | 'USD';\n",
  "src/log.ts": "export function log(m: string) { console.log(m); }\n",
  "src/orphan.ts": "export function orphan() { return 1; }\n",
  "app/dashboard/page.tsx": "export default function Page() { return <main />; }\n",
};

describe("per-file summary", () => {
  it("finds unused imports, unused module-level declarations and unreachable code", () => {
    const s = summarizeModule("src/money.ts", APP["src/money.ts"]);
    expect(s.moduleKind).toBe("esm");
    expect(s.unusedImports.map((u) => u.local).sort()).toEqual(["Currency", "floor"]);
    expect(s.unusedLocals.map((l) => [l.name, l.removable])).toEqual([
      ["legacyFormat", true],
      ["TAX_RATE", true],
      ["started", false], // Date.now() could have side effects: never auto-removed
    ]);
    expect(s.unreachable.map((u) => [u.kind, u.startLine, u.removable])).toEqual([
      ["after_exit", 22, true],
      ["constant_condition", 24, true],
    ]);
    expect(s.exports.map((e) => e.name).sort()).toEqual(["check", "formatPrice", "unusedExport"]);
  });

  it("keeps the React import of JSX files, and marks unused globals of plain scripts as global (decided across files)", () => {
    const jsx = summarizeModule("a.jsx", 'import React from "react";\nexport const A = () => <div />;\n');
    expect(jsx.unusedImports).toEqual([]);
    const script = summarizeModule("legacy.js", "function toggleTheme() { document.body.classList.toggle('dark'); }\n");
    expect(script.moduleKind).toBe("script");
    // A classic script's top-level function is a global: only the cross-file pass can say whether it's used.
    expect(script.unusedLocals).toEqual([expect.objectContaining({ name: "toggleTheme", scope: "global" })]);
  });

  it("flags dynamic loading and names used in strings", () => {
    const s = summarizeModule("loader.ts", 'export async function load(name: string) { return import(`./plugins/${name}`); }\nconst handlers = { "onSave": 1 };\nexport { handlers };\n');
    expect(s.dynamicLoading).toBe(true);
    expect(s.identifierStrings).toContain("onSave");
  });

  it("doesn't analyse files that don't parse", () => {
    const s = summarizeModule("broken.ts", "export function (");
    expect(s.parseOk).toBe(false);
    expect(s.unusedLocals).toEqual([]);
  });
});

describe("repository analysis", () => {
  it("treats scripts that HTML pages load by exact path as used, and only near-matches as doubtful", () => {
    const r = analyze({
      "index.html": '<html><body><script src="script.js"></script><script src="/js/menu.js?v=2"></script></body></html>',
      "script.js": "document.title = 'Shop';\n",
      "js/menu.js": "document.body.dataset.menu = 'on';\n",
      "site/index.html": '<script src="other.js"></script>',
      "site/script.js": "document.title = 'Old';\n",
    });
    expect(find(r, "unused_file", null, "script.js")).toBeUndefined();
    expect(find(r, "unused_file", null, "js/menu.js")).toBeUndefined();
    expect(r.referenced).toContainEqual(expect.objectContaining({ itemType: "file", filePath: "script.js", referencedBy: ['index.html (loads "script.js")'] }));
    // site/script.js isn't loaded by site/index.html; the root page's "script.js" is only a near match.
    expect(find(r, "unused_file", null, "site/script.js")).toMatchObject({ actionable: false });
  });

  it("grades each candidate by evidence and only proposes deletions it can justify", () => {
    const r = analyze(APP);
    expect(find(r, "unused_import", "floor")).toMatchObject({ actionable: true, proposedAction: "remove_import", evidence: "strong" });
    expect(find(r, "unused_import", "log", "src/index.ts")).toMatchObject({ actionable: true });
    expect(find(r, "unused_declaration", "legacyFormat")).toMatchObject({ actionable: true, proposedAction: "remove_declaration", startLine: 10, endLine: 12 });
    expect(find(r, "unused_declaration", "started")).toMatchObject({ actionable: false, proposedAction: "review_only" });
    expect(find(r, "unreachable_code", null)).toMatchObject({ actionable: true, proposedAction: "remove_unreachable" });
    // Exports nobody imports: strong only when the declaration is removable and unused locally.
    expect(find(r, "unused_export", "unusedExport")).toMatchObject({ actionable: true, proposedAction: "remove_declaration" });
    expect(find(r, "unused_export", "check")).toMatchObject({ actionable: true });
    expect(find(r, "unused_export", "formatPrice")).toBeUndefined();
    // Only imported by an unused import: reported, but never deleted before that import.
    expect(find(r, "unused_export", "floor")).toMatchObject({ actionable: false, evidence: "weak", reasons: [expect.objectContaining({ code: "IMPORTED_BUT_UNUSED" })] });
  });

  it("proposes deleting a file only with strong evidence, and never entry points or convention files", () => {
    const r = analyze(APP);
    expect(find(r, "unused_file", null, "src/orphan.ts")).toMatchObject({ actionable: true, proposedAction: "delete_file", evidence: "strong" });
    expect(find(r, "unused_file", null, "src/index.ts")).toBeUndefined(); // naming convention entry point
    expect(find(r, "unused_file", null, "app/dashboard/page.tsx")).toBeUndefined(); // Next.js route
    expect(find(r, "unused_file", null, "src/money.ts")).toBeUndefined(); // imported
  });

  it("downgrades file deletions to review-only when the repository loads code in ways it can't follow", () => {
    const dynamic = analyze({ ...APP, "src/loader.ts": "export const load = (n: string) => import(`./x/${n}`);\n" });
    expect(find(dynamic, "unused_file", null, "src/orphan.ts")).toMatchObject({ actionable: false, proposedAction: "review_only" });
    expect(dynamic.limitations.join(" ")).toMatch(/computed name/);

    // Configuration naming the exact path loads the file: it is used.
    const loaded = analyze({ ...APP, "deploy.yaml": "handler: src/orphan.ts\n" });
    expect(find(loaded, "unused_file", null, "src/orphan.ts")).toBeUndefined();
    expect(loaded.referenced).toContainEqual(expect.objectContaining({ filePath: "src/orphan.ts", referencedBy: ['deploy.yaml (loads "src/orphan.ts")'] }));
    // A name-only mention is a doubt, not proof: review-only.
    const mentioned = analyze({ ...APP, "deploy.yaml": "handler: orphan.ts\n" });
    expect(find(mentioned, "unused_file", null, "src/orphan.ts")).toMatchObject({ actionable: false });
    expect(find(mentioned, "unused_file", null, "src/orphan.ts")!.reviewOnlyReason).toMatch(/deploy\.yaml/);

    const vue = analyzeRepository({ summaries: Object.entries(APP).map(([p, t]) => summarizeFile(p, t)), allPaths: [...Object.keys(APP), "src/App.vue"] });
    expect(find(vue, "unused_file", null, "src/orphan.ts")).toMatchObject({ actionable: false });
  });

  it("treats exports of published packages as possibly used elsewhere", () => {
    const lib = analyze({ ...APP, "package.json": JSON.stringify({ name: "money-lib", main: "dist/index.js" }) });
    expect(find(lib, "unused_export", "unusedExport")).toMatchObject({ actionable: false, evidence: "weak" });
  });

  it("resolves tsconfig path aliases and the .js → .ts convention", () => {
    const r = analyze({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }',
      "src/main.ts": 'import { a } from "@/util";\nimport { b } from "./other.js";\nconsole.log(a, b);\n',
      "src/util.ts": "export const a = 1;\n",
      "src/other.ts": "export const b = 2;\n",
    });
    expect(find(r, "unused_file", null, "src/util.ts")).toBeUndefined();
    expect(find(r, "unused_file", null, "src/other.ts")).toBeUndefined();
    expect(r.stats.unresolvedAliases).toBe(0);
  });

  it("reports identical function bodies as review-only duplicates", () => {
    const body = "{\n  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n  return Math.round(total * 100) / 100;\n}";
    const r = analyze({
      "src/main.ts": 'import { sumA } from "./a";\nimport { sumB } from "./b";\nconsole.log(sumA, sumB);\n',
      "src/a.ts": `export function sumA(items: { price: number; quantity: number }[]) ${body}\n`,
      "src/b.ts": `export function sumB(items: { price: number; quantity: number }[]) ${body}\n`,
    });
    expect(find(r, "duplicate_definition", "sumB")).toMatchObject({ actionable: false, proposedAction: "review_only", related: [{ path: "src/a.ts", line: 1, note: "identical to sumA" }] });
  });
});

describe("proposed edits", () => {
  const money = APP["src/money.ts"];
  const lines = (t: string) => t.split("\n");

  it("deletes exactly the target lines (and an attached doc comment), nothing else", () => {
    const r = applyCodeEdits("src/money.ts", money, [{ findingId: "f1", action: "remove_declaration", symbol: "legacyFormat", startLine: 10, endLine: 12 }]);
    expect(r.status).toBe("changed");
    const removed = lines(money).filter((l) => !lines(r.updated).includes(l));
    expect(removed).toEqual(["/** Old helper, no longer used. */", "function legacyFormat(n: number) {", "  return String(n);"]);
    expect(r.updated).toContain("/** Formats a price. */"); // the other doc comment stays
    expect(r.deletions).toEqual([{ findingId: "f1", startLine: 10, endLine: 12, description: 'Delete the unused declaration "legacyFormat" (lines 10–12).' }]);
  });

  it("removes one binding from a shared import and whole unused import statements", () => {
    const r = applyCodeEdits("src/money.ts", money, [
      { findingId: "a", action: "remove_import", symbol: "floor", startLine: 1, endLine: 1 },
      { findingId: "b", action: "remove_import", symbol: "Currency", startLine: 2, endLine: 2 },
    ]);
    expect(lines(r.updated).slice(0, 2)).toEqual(['import { round } from "./math";', ""]);
    expect(r.updated).not.toContain("Currency");
  });

  it("removes unreachable code", () => {
    const r = applyCodeEdits("src/money.ts", money, [
      { findingId: "u1", action: "remove_unreachable", symbol: null, startLine: 22, endLine: 22 },
      { findingId: "u2", action: "remove_unreachable", symbol: null, startLine: 24, endLine: 26 },
    ]);
    expect(r.status).toBe("changed");
    expect(r.updated).not.toContain("never");
    expect(r.updated).not.toContain("disabled");
    expect(r.updated).toContain("return true;");
    expect(r.updated).toContain("return false;");
  });

  it("refuses the whole file when a target changed or isn't removable", () => {
    const usedNow = money.replace("return String(n);", "return String(n);\n}\nexport const again = () => legacyFormat(1);\nfunction _x() {");
    const changed = applyCodeEdits("src/money.ts", usedNow, [{ findingId: "f1", action: "remove_declaration", symbol: "legacyFormat", startLine: 10, endLine: 12 }]);
    expect(changed).toMatchObject({ status: "refused", updated: usedNow });
    expect(changed.problems[0]!.code).toBe("TARGET_CHANGED");

    const impure = applyCodeEdits("src/money.ts", money, [{ findingId: "s", action: "remove_declaration", symbol: "started", startLine: 15, endLine: 15 }]);
    expect(impure.status).toBe("refused");
  });

  it("reports imports that become unused instead of removing them", () => {
    const text = 'import { round } from "./math";\n\nfunction old() {\n  return round(1);\n}\n\nexport const x = 1;\n';
    const r = applyCodeEdits("src/a.ts", text, [{ findingId: "o", action: "remove_declaration", symbol: "old", startLine: 3, endLine: 5 }]);
    expect(r.status).toBe("changed");
    expect(r.updated).toContain('import { round } from "./math";');
    expect(r.followUps).toEqual(["round"]);
  });
});
