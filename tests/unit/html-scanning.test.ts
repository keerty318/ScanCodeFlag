// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DetectionEngine, InMemoryRepositorySource } from "@/domain/detection";
import { engineFromSettings } from "@/domain/detection/from-settings";
import { inlineScriptCode } from "@/domain/detection/languages/adapters";
import { DEFAULT_SETTINGS } from "@/domain/models/settings";
import { noScannableFilesWarning } from "@/domain/scans/stages";

/**
 * Regression for scans of HTML-only repositories that reported 0 / 0 files:
 * HTML was never scanned, so flags in inline <script> code were invisible.
 */

const PAGE = [
  "<!doctype html>",
  "<html>",
  '<head><script src="https://cdn.example.com/sdk.js"></script></head>',
  '<body onclick="isFeatureEnabled(\'from-markup\')">',
  "<p>isFeatureEnabled('in-text')</p>",
  "<script>",
  "  if (isFeatureEnabled('new-checkout')) {",
  "    showCheckout();",
  "  }",
  "</script>",
  '<script type="application/json">{"isFeatureEnabled(\'json-data\')": true}</script>',
  '<script type="module">remoteConfig.getBoolean("dark_mode");</script>',
  "</body>",
  "</html>",
].join("\n");

describe("HTML inline scripts", () => {
  it("keeps only inline JavaScript, preserving offsets and line breaks", () => {
    const code = inlineScriptCode(PAGE);
    expect(code).toHaveLength(PAGE.length);
    expect(code.split("\n")).toHaveLength(PAGE.split("\n").length);
    expect(code).toContain("isFeatureEnabled('new-checkout')");
    expect(code).toContain('remoteConfig.getBoolean("dark_mode")');
    expect(code).not.toContain("from-markup");
    expect(code).not.toContain("in-text");
    expect(code).not.toContain("json-data");
  });

  it("detects flags in inline scripts only, with the HTML file's real line numbers and snippets", async () => {
    const report = await new DetectionEngine().scanRepository(new InMemoryRepositorySource({ "index.html": PAGE }));
    expect(report.stats.filesScanned).toBe(1);
    expect(report.flags.map((f) => f.flagKey).sort()).toEqual(["dark_mode", "new-checkout"]);
    const checkout = report.detections.find((d) => d.flagKey === "new-checkout")!;
    expect(checkout).toMatchObject({ sourceFile: "index.html", lineNumber: 7, language: "javascript" });
    expect(checkout.conditionalBehavior.kind).toBe("if");
    expect(checkout.codeSnippet).toBe("if (isFeatureEnabled('new-checkout')) {");
  });

  it("scans a real-shaped HTML-only repository and honestly finds zero flags", async () => {
    const page = "<html><body><button onclick=\"toggleTheme()\">Theme</button><script>function toggleTheme() { document.body.classList.toggle('dark'); }</script></body></html>";
    const engine = engineFromSettings(DEFAULT_SETTINGS.scanning);
    expect(engine.shouldScan("index.html")).toBe(true);
    const report = await engine.scanRepository(new InMemoryRepositorySource({ "index.html": page }));
    expect(report.stats.filesScanned).toBe(1);
    expect(report.flags).toEqual([]);
  });
});

describe("default scan settings match what the scanner supports", () => {
  const engine = engineFromSettings(DEFAULT_SETTINGS.scanning);
  it.each(["src/a.ts", "a.tsx", "b.mts", "c.cts", "d.js", "e.mjs", "f.py", "g.go", "H.java", "index.html", "page.htm", "config/flags.json", ".env.example"])(
    "scans %s",
    (path) => expect(engine.shouldScan(path)).toBe(true),
  );
  it.each(["README.md", "style.css", "logo.png", "node_modules/x/index.js", "dist/app.js", "types.d.ts", ".env", ".env.production", "deploy/key.pem", "package-lock.json"])("skips %s", (path) =>
    expect(engine.shouldScan(path)).toBe(false),
  );
});

describe("NO_SCANNABLE_FILES warning", () => {
  it("says what the branch contained", () => {
    expect(noScannableFilesWarning([]).message).toBe("This branch contains no files.");
    const w = noScannableFilesWarning(["README.md", "docs/a.md", "style.css", "LICENSE"]);
    expect(w.code).toBe("NO_SCANNABLE_FILES");
    expect(w.message).toContain("None of the 4 file(s)");
    expect(w.message).toContain(".md (2)");
    expect(w.message).toContain("(no extension) (1)");
  });
});
