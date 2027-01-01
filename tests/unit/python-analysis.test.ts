// @vitest-environment node
import { describe, expect, it } from "vitest";
import { summarizeFile } from "@/domain/code-analysis/analyzers";
import { analyzeRepository } from "@/domain/code-analysis/cross-file";
import { resolvePythonImport, summarizePython } from "@/domain/code-analysis/python";

const analyze = (files: Record<string, string>) =>
  analyzeRepository({ summaries: Object.entries(files).map(([p, t]) => summarizeFile(p, t)), allPaths: Object.keys(files) });
const find = (r: ReturnType<typeof analyze>, kind: string, symbol?: string | null, file?: string) =>
  r.findings.find((f) => f.kind === kind && (symbol === undefined || f.symbol === symbol) && (file === undefined || f.filePath === file));

const SERVICE = [
  "import os",
  "import json as js",
  "from typing import TYPE_CHECKING, Optional",
  "from .models import (",
  "    Order,",
  "    Customer as Client,",
  ")",
  "",
  "__all__ = ['public_api']",
  "",
  "",
  "def public_api(order: 'Order') -> Optional[str]:",
  "    path = os.path.join('a', 'b')",
  "    return path",
  "    print('never runs')",
  "",
  "",
  "def _private_helper():",
  "    return 1",
  "",
  "",
  "def _used_helper():",
  "    return 2",
  "",
  "",
  "@app.route('/x')",
  "def _registered():",
  "    return _used_helper()",
  "",
  "",
  "_CACHE = {}",
  "RETRIES = 3",
  "",
].join("\n");

describe("Python analyzer", () => {
  it("finds unused imports and private module-level code, conservatively", () => {
    const s = summarizePython("shop/service.py", SERVICE);
    expect(s).toMatchObject({ language: "python", parseOk: true, moduleKind: "python" });
    expect(s.unusedImports.map((u) => u.local).sort()).toEqual(["Client", "TYPE_CHECKING", "js"]);
    // Used in a string annotation: not unused.
    expect(s.unusedImports.map((u) => u.local)).not.toContain("Order");
    expect(s.unusedLocals.map((l) => l.name).sort()).toEqual(["_CACHE", "_private_helper"]);
    // Decorated (registered) and referenced helpers are never reported.
    expect(s.unusedLocals.map((l) => l.name)).not.toContain("_registered");
    expect(s.unusedLocals.map((l) => l.name)).not.toContain("_used_helper");
    expect(s.exports.map((e) => e.name).sort()).toEqual(["RETRIES", "public_api"]);
    expect(s.unreachable).toEqual([expect.objectContaining({ startLine: 15, endLine: 15 })]);
    expect(s.declarations!.find((d) => d.name === "_used_helper")).toMatchObject({ localRefs: 1, exported: false });
  });

  it("treats package __init__ imports as re-exports and flags dynamic loading", () => {
    expect(summarizePython("pkg/__init__.py", "from .core import thing\n").unusedImports).toEqual([]);
    expect(summarizePython("loader.py", "import importlib\nmod = importlib.import_module(name)\n").dynamicLoading).toBe(true);
  });

  it("doesn't analyse files it can't parse", () => {
    expect(summarizePython("broken.py", "def f(:\n    return (1\n").parseOk).toBe(false);
  });

  it("resolves absolute, relative, src-layout and submodule imports", () => {
    const files = new Set(["shop/__init__.py", "shop/models.py", "shop/service.py", "src/billing/tax.py", "src/billing/__init__.py"]);
    expect(resolvePythonImport("shop/service.py", ".models", files)).toBe("shop/models.py");
    expect(resolvePythonImport("shop/service.py", "shop.models", files)).toBe("shop/models.py");
    expect(resolvePythonImport("shop/service.py", "billing.tax", files)).toBe("src/billing/tax.py");
    expect(resolvePythonImport("shop/service.py", ".", files)).toBe("shop/__init__.py");
    expect(resolvePythonImport("shop/service.py", "requests", files)).toBe("external");
    expect(resolvePythonImport("shop/service.py", "shop.missing", files)).toBe("unresolved");
  });

  it("reports Python findings as review-only, with explicit statuses and never auto-deleting", () => {
    const r = analyze({
      "shop/__init__.py": "",
      "shop/models.py": "class Order:\n    pass\n\nclass Customer:\n    pass\n",
      "shop/service.py": SERVICE,
      "shop/orphan.py": "def lonely():\n    return 0\n",
      "shop/views.py": "from .service import public_api\n",
    });
    const imp = find(r, "unused_import", "js")!;
    expect(imp).toMatchObject({ language: "python", rule: "python.unused-import", actionable: false, usageStatus: "confirmed_unused", isReferenced: "false", evidence: "strong" });
    expect(imp.reviewOnlyReason).toMatch(/Automatic cleanup isn't supported for Python/);
    expect(find(r, "unused_declaration", "_private_helper")).toMatchObject({ usageStatus: "confirmed_unused", actionable: false });
    expect(find(r, "unused_file", null, "shop/orphan.py")).toMatchObject({ actionable: false, usageStatus: "potentially_unused" });
    // views.py is a framework convention file; models.py is imported.
    expect(find(r, "unused_file", null, "shop/views.py")).toBeUndefined();
    expect(find(r, "unused_file", null, "shop/models.py")).toBeUndefined();
    // Retained items are listed: the imported module and the public function others use.
    expect(r.referenced).toContainEqual(expect.objectContaining({ itemType: "file", filePath: "shop/service.py", referencedBy: ["shop/views.py"] }));
    expect(r.stats.byLanguage).toEqual({ python: 5 });
  });

  it("treats modules named in settings strings as used", () => {
    const r = analyze({
      "proj/settings.py": "INSTALLED_APPS = ['proj.reports']\nCELERY_IMPORTS = ('proj.jobs.nightly:run',)\n",
      "proj/reports.py": "def build():\n    return 1\n",
      "proj/jobs/nightly.py": "def run():\n    return 2\n",
    });
    expect(find(r, "unused_file", null, "proj/reports.py")).toMatchObject({ evidence: "moderate", usageStatus: "potentially_unused" });
    expect(find(r, "unused_file", null, "proj/reports.py")!.reviewOnlyReason).toMatch(/proj\/settings\.py mentions "proj\.reports"/);
    expect(find(r, "unused_file", null, "proj/jobs/nightly.py")!.reviewOnlyReason).toMatch(/mentions "proj\.jobs\.nightly"/);
  });
});
