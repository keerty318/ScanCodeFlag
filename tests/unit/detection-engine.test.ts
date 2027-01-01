// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CustomPatternError,
  DetectionEngine,
  InMemoryRepositorySource,
  ProviderRepositorySource,
  validateCustomPattern,
  type Detection,
  type ScanReport,
} from "@/domain/detection";
import { globToRegExp } from "@/domain/detection/glob";
import { adapterForPath, enclosingScopes } from "@/domain/detection/languages/adapters";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { LocalDirectorySource } from "@/lib/detection/local-directory-source";

const ROOT = "tests/fixtures/sample-repos";
const engine = new DetectionEngine();
const reports: Record<string, ScanReport> = {};

beforeAll(async () => {
  for (const repo of [
    "js-app",
    "ts-service",
    "python-app",
    "java-app",
    "go-app",
    "false-positives",
  ]) {
    reports[repo] = await engine.scanRepository(new LocalDirectorySource(join(ROOT, repo)));
  }
});

/** 1-based line of the n-th occurrence of `needle` in a fixture file. */
function lineOf(repo: string, file: string, needle: string, occurrence = 1): number {
  const lines = readFileSync(join(ROOT, repo, file), "utf8").split("\n");
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(needle) && ++seen === occurrence) return i + 1;
  }
  throw new Error(`"${needle}" not found in ${file}`);
}

const keys = (repo: string) => [...new Set(reports[repo]!.detections.map((d) => d.flagKey))].sort();
const find = (repo: string, key: string, n = 0): Detection =>
  reports[repo]!.detections.filter((d) => d.flagKey === key)[n]!;

// ------------------------------------------------------------------ detection

describe("correct detection per language", () => {
  it("JavaScript: generic calls, LaunchDarkly, index access and flag-like env vars", () => {
    expect(keys("js-app")).toEqual([
      "FEATURE_BETA_SEARCH",
      "discount-banner",
      "express-checkout",
      "new-checkout",
    ]);
    expect(find("js-app", "discount-banner")).toMatchObject({
      language: "javascript",
      detectionMethod: "launchdarkly:typed-variation",
      surroundingFunction: "priceFor",
      confidence: 0.95,
    });
    expect(find("js-app", "express-checkout")).toMatchObject({
      detectionMethod: "generic:container-index",
      surroundingFunction: "ExpressCheckout",
      conditionalBehavior: { kind: "logical" },
    });
  });

  it("TypeScript: Unleash, Split (single and list), ConfigCat, Firebase Remote Config, property access, boolean config", () => {
    expect(keys("ts-service")).toEqual([
      "billing.stripe-v2",
      "billing_new_tax_engine",
      "billing_retry_policy",
      "dark-mode",
      "enableInvoiceV2",
      "invoice-pdf-export",
      "invoice_dark_mode",
      "legacyInvoices",
    ]);
    expect(find("ts-service", "billing.stripe-v2")).toMatchObject({
      language: "typescript",
      detectionMethod: "unleash:client",
      surroundingFunction: "charge",
      surroundingClass: "BillingService",
      conditionalBehavior: { kind: "if", negated: false },
    });
    expect(find("ts-service", "invoice-pdf-export").detectionMethod).toBe("configcat:client");
    expect(find("ts-service", "invoice_dark_mode").detectionMethod).toBe(
      "firebase-remote-config:modular",
    );
    expect(find("ts-service", "billing_new_tax_engine").detectionMethod).toBe("split:treatments");
    expect(find("ts-service", "legacyInvoices")).toMatchObject({
      detectionMethod: "generic:container-property",
      conditionalBehavior: { kind: "return" },
    });
    expect(find("ts-service", "legacyInvoices").confidence).toBeLessThan(0.7);
    expect(find("ts-service", "enableInvoiceV2").detectionMethod).toBe(
      "boolean-config:literal-key",
    );
  });

  it("Python: function calls, Unleash, LaunchDarkly, dict access, env vars, constants and dict config", () => {
    expect(keys("python-app")).toEqual([
      "FEATURE_NEW_REPORTS",
      "FF_REPORTS_BETA",
      "enable_scheduled_reports",
      "reports-summary-card",
      "reports.csv-streaming",
      "reports.kill-switch",
      "reports.pdf-v2",
    ]);
    expect(find("python-app", "reports.pdf-v2")).toMatchObject({
      language: "python",
      surroundingFunction: "generate",
      surroundingClass: "ReportService",
      conditionalBehavior: { kind: "if", hasElse: true },
    });
    expect(find("python-app", "reports.csv-streaming")).toMatchObject({
      detectionMethod: "unleash:client-in-unleash-file",
      conditionalBehavior: { kind: "else-if", hasElse: true },
    });
    expect(find("python-app", "reports-summary-card").detectionMethod).toBe(
      "launchdarkly:variation",
    );
    expect(find("python-app", "reports.kill-switch")).toMatchObject({
      surroundingFunction: "beta_enabled",
      surroundingClass: null,
      conditionalBehavior: { kind: "logical", negated: true },
    });
  });

  it("Java: LaunchDarkly, Unleash, static helper, System.getenv and boolean fields", () => {
    expect(keys("java-app")).toEqual([
      "ENABLE_FAST_LANE",
      "FEATURE_PAYPAL",
      "checkout.address-autocomplete",
      "checkout.paypal",
      "one-click-checkout",
    ]);
    const file = "src/main/java/com/acme/checkout/CheckoutController.java";
    expect(find("java-app", "one-click-checkout")).toMatchObject({
      language: "java",
      sourceFile: file,
      surroundingFunction: "checkout",
      surroundingClass: "CheckoutController",
      detectionMethod: "launchdarkly:typed-variation",
    });
    expect(find("java-app", "checkout.address-autocomplete").conditionalBehavior).toEqual({
      kind: "if",
      negated: false,
      hasElse: true,
    });
    expect(find("java-app", "ENABLE_FAST_LANE")).toMatchObject({
      surroundingFunction: null,
      surroundingClass: "CheckoutController",
    });
  });

  it("Go: LaunchDarkly typed variations, generic helpers, os.Getenv and constants, with receiver types as classes", () => {
    expect(keys("go-app")).toEqual([
      "EnableRefundsV2",
      "FEATURE_WEBHOOKS_V2",
      "payments.partial-refunds",
      "payments.refunds-v2",
    ]);
    expect(find("go-app", "payments.refunds-v2")).toMatchObject({
      language: "go",
      surroundingFunction: "Refund",
      surroundingClass: "Service",
      detectionMethod: "launchdarkly:typed-variation",
    });
    expect(find("go-app", "payments.partial-refunds")).toMatchObject({
      surroundingFunction: "refundV2",
      conditionalBehavior: { kind: "if" },
    });
    expect(find("go-app", "FEATURE_WEBHOOKS_V2")).toMatchObject({
      surroundingFunction: "Webhooks",
      surroundingClass: null,
    });
  });
});

// ------------------------------------------------------------------ line numbers & fields

describe("line numbers and snippets", () => {
  it("reports the exact line and column of each key", () => {
    const checks: [string, string, string, string, number?][] = [
      ["js-app", "src/checkout.js", "new-checkout", 'isFeatureEnabled("new-checkout")'],
      ["js-app", "src/checkout.js", "discount-banner", "discount-banner"],
      ["ts-service", "src/billing.service.ts", "invoice_dark_mode", "invoice_dark_mode"],
      ["python-app", "app/features.py", "reports.kill-switch", "reports.kill-switch"],
      [
        "java-app",
        "src/main/java/com/acme/checkout/CheckoutController.java",
        "checkout.paypal",
        "checkout.paypal",
      ],
      [
        "go-app",
        "internal/payments/payments.go",
        "payments.partial-refunds",
        "payments.partial-refunds",
      ],
    ];
    for (const [repo, file, key, needle] of checks) {
      const detection = find(repo, key);
      expect(detection.lineNumber, `${repo} ${key}`).toBe(lineOf(repo, file, needle));
      const line = readFileSync(join(ROOT, repo, file), "utf8").split("\n")[
        detection.lineNumber - 1
      ]!;
      expect(line.slice(detection.column - 1, detection.column - 1 + key.length)).toBe(key);
      expect(detection.codeSnippet).toBe(line.trim());
    }
  });

  it("returns every required field", () => {
    for (const report of Object.values(reports)) {
      for (const d of report.detections) {
        expect(Object.keys(d).sort()).toEqual(
          [
            "codeSnippet",
            "column",
            "conditionalBehavior",
            "confidence",
            "detectionMethod",
            "flagKey",
            "inTest",
            "language",
            "lineNumber",
            "references",
            "sourceFile",
            "surroundingClass",
            "surroundingFunction",
          ].sort(),
        );
        expect(d.confidence).toBeGreaterThan(0);
        expect(d.confidence).toBeLessThanOrEqual(1);
      }
    }
  });
});

// ------------------------------------------------------------------ duplicates & references

describe("duplicates and multiple references", () => {
  it("counts every reference to a flag across files", () => {
    const refs = reports["js-app"]!.detections.filter((d) => d.flagKey === "new-checkout");
    expect(refs.map((r) => [r.sourceFile, r.lineNumber])).toEqual([
      ["src/checkout.js", lineOf("js-app", "src/checkout.js", "new-checkout", 1)],
      ["src/checkout.js", lineOf("js-app", "src/checkout.js", "new-checkout", 2)],
      ["src/checkout.test.js", lineOf("js-app", "src/checkout.test.js", "new-checkout")],
    ]);
    expect(refs.every((r) => r.references === 3)).toBe(true);
    expect(reports["js-app"]!.flags.find((f) => f.flagKey === "new-checkout")).toMatchObject({
      references: 3,
      files: ["src/checkout.js", "src/checkout.test.js"],
    });
    expect(find("js-app", "new-checkout", 1).conditionalBehavior).toMatchObject({
      kind: "if",
      negated: true,
    });
  });

  it("collapses one occurrence matched by several detectors into one detection, preferring the provider", () => {
    const dark = reports["ts-service"]!.detections.filter((d) => d.flagKey === "dark-mode");
    expect(dark).toHaveLength(1);
    expect(dark[0]!.detectionMethod).toBe("unleash:react-hook");
  });

  it("keeps separate references on different lines, and list entries separately", () => {
    const retry = reports["ts-service"]!.detections.filter(
      (d) => d.flagKey === "billing_retry_policy",
    );
    expect(retry.map((d) => d.detectionMethod)).toEqual(["split:treatment", "split:treatments"]);
    expect(retry[0]!.references).toBe(2);
  });

  it("trusts references in test files less", () => {
    const [prod, , test] = reports["js-app"]!.detections.filter(
      (d) => d.flagKey === "new-checkout",
    );
    expect(test!.confidence).toBeLessThan(prod!.confidence);
  });
});

// ------------------------------------------------------------------ unsupported syntax

describe("unsupported syntax", () => {
  it("reports dynamic keys and concatenations as unresolved instead of guessing", () => {
    const unresolved = reports["false-positives"]!.unresolved;
    expect(unresolved.map((u) => [u.lineNumber, u.reason])).toEqual([
      [lineOf("false-positives", "src/noise.ts", "flag_${region}"), "dynamic-key"],
      [lineOf("false-positives", "src/noise.ts", '"concat-" + suffix'), "concatenation"],
    ]);
    expect(reports["ts-service"]!.unresolved).toEqual([
      expect.objectContaining({
        lineNumber: lineOf("ts-service", "src/billing.service.ts", "unleash.isEnabled(name)"),
        reason: "dynamic-key",
      }),
    ]);
  });

  it("rejects keys outside the flag-key alphabet", () => {
    expect(keys("false-positives")).not.toContain("bad key with spaces");
  });

  it("skips unsupported languages, declaration files and minified bundles", () => {
    expect(reports["false-positives"]!.stats.filesScanned).toBe(1); // deploy.rb not scanned
    expect(reports["ts-service"]!.stats.filesScanned).toBe(2); // types.d.ts skipped
    expect(keys("ts-service")).not.toContain("declared-flag");
    expect(keys("js-app")).not.toContain("minified-flag");
    expect(adapterForPath("deploy.rb")).toBeNull();
  });
});

// ------------------------------------------------------------------ false positives

describe("false-positive resistance", () => {
  it("finds nothing in code that only looks flag-like", () => {
    expect(reports["false-positives"]!.detections).toEqual([]);
  });

  it("ignores comments, string literals, docstrings and raw strings in every language", () => {
    const all = Object.values(reports).flatMap((r) => r.detections.map((d) => d.flagKey));
    for (const key of [
      "commented-out-flag",
      "block-comment-flag",
      "inside-a-string",
      "docstring-flag",
      "commented-flag",
      "commented-go-flag",
      "raw-string-flag",
      "template-flag",
      "not-a-flag",
    ]) {
      expect(all).not.toContain(key);
    }
  });

  it("ignores non-flag env vars, generic booleans and local variables", () => {
    const all = Object.values(reports).flatMap((r) => r.detections.map((d) => d.flagKey));
    for (const key of [
      "API_BASE_URL",
      "JAVA_HOME",
      "DATABASE_URL",
      "debug",
      "visible",
      "isLoading",
      "retryCount",
      "MAX_RETRIES",
      "enableRetry",
      "length",
    ]) {
      expect(all).not.toContain(key);
    }
  });
});

// ------------------------------------------------------------------ custom patterns

describe("custom patterns", () => {
  it("detects configured helper functions and regexes", () => {
    const custom = new DetectionEngine({
      custom: {
        functionNames: ["checkFlag", "sdk.flags.on"],
        patterns: [
          {
            name: "annotation",
            regex: String.raw`@FeatureToggle\(\s*"(?<key>[\w.-]+)"\s*\)`,
            confidence: 0.8,
          },
        ],
      },
    });
    const { detections } = custom.scanFile(
      "src/App.java",
      [
        "class App {",
        '  @FeatureToggle("annotated-flag")',
        "  void run() {",
        '    if (checkFlag("custom-helper")) {}',
        '    sdk.flags.on("qualified-helper");',
        '    other.checkFlag("not-bare");',
        "  }",
        "}",
      ].join("\n"),
    );
    expect(detections.map((d) => [d.flagKey, d.detectionMethod, d.lineNumber])).toEqual([
      ["annotated-flag", "custom:pattern:annotation", 2],
      ["custom-helper", "custom:function", 4],
      ["qualified-helper", "custom:function:sdk.flags.on", 5],
    ]);
  });

  it("validates custom regexes", () => {
    expect(() => validateCustomPattern({ name: "nokey", regex: 'flag\\("(\\w+)"\\)' })).toThrow(
      CustomPatternError,
    );
    expect(() => validateCustomPattern({ name: "redos", regex: "(?<key>(a+)+)" })).toThrow(
      /nested quantifiers/,
    );
    expect(() => validateCustomPattern({ name: "broken", regex: "(?<key>[" })).toThrow(
      /not a valid regular expression/,
    );
    expect(() =>
      validateCustomPattern({ name: "long", regex: `(?<key>${"a".repeat(400)})` }),
    ).toThrow(/longer than/);
    expect(() => new DetectionEngine({ custom: { functionNames: ["bad name!"] } })).toThrow(
      CustomPatternError,
    );
  });
});

// ------------------------------------------------------------------ adapters, globs, sources, performance

describe("language adapters", () => {
  it("finds functions and classes for each language", () => {
    const cases: [string, string, string, string | null, string | null][] = [
      ["a.ts", "export class A {\n  run(): void {\n    MARK;\n  }\n}", "MARK", "run", "A"],
      ["a.js", "const handler = async (req) => {\n  MARK;\n};", "MARK", "handler", null],
      [
        "a.py",
        "class A:\n    def run(self):\n        MARK\n\ndef top():\n    pass",
        "MARK",
        "run",
        "A",
      ],
      [
        "A.java",
        "public class A {\n  private int run(String x) throws Exception {\n    MARK;\n  }\n}",
        "MARK",
        "run",
        "A",
      ],
      ["a.go", "type T struct{}\n\nfunc helper() {\n\tMARK\n}", "MARK", "helper", null],
    ];
    for (const [path, src, mark, fn, cls] of cases) {
      const file = adapterForPath(path)!.prepare(path, src);
      expect(enclosingScopes(file.scopes, src.indexOf(mark)), path).toEqual({ fn, cls });
    }
  });

  it("keeps offsets stable when blanking comments and strings", () => {
    const src = "const a = 'x'; // note\n/* block\ncomment */ b";
    const file = adapterForPath("x.ts")!.prepare("x.ts", src);
    expect(file.code.length).toBe(src.length);
    expect(file.code.split("\n")).toHaveLength(src.split("\n").length);
    expect(file.code).not.toContain("note");
    expect(file.strings).toEqual([[10, 13]]);
    expect(file.structure.slice(10, 13)).toBe("' '");
  });
});

describe("engine options and sources", () => {
  it("matches globs with **, * and braces", () => {
    expect(globToRegExp("**/*.{ts,tsx}").test("src/a/b.tsx")).toBe(true);
    expect(globToRegExp("**/*.{ts,tsx}").test("b.ts")).toBe(true);
    expect(globToRegExp("src/*.js").test("src/a/b.js")).toBe(false);
    expect(globToRegExp("**/node_modules/**").test("a/node_modules/x/y.js")).toBe(true);
  });

  it("honours include/exclude globs, size limits and minimum confidence", async () => {
    const source = new InMemoryRepositorySource({
      "src/a.ts": 'isFeatureEnabled("kept"); flags.lowConfidence;',
      "src/generated/b.ts": 'isFeatureEnabled("excluded")',
      "big.ts": `isFeatureEnabled("too-big");${" ".repeat(2000)}`,
    });
    const report = await new DetectionEngine({
      excludeGlobs: ["src/generated/**"],
      maxFileBytes: 1000,
      minConfidence: 0.7,
    }).scanRepository(source);
    expect(report.detections.map((d) => d.flagKey)).toEqual(["kept"]);
    expect(report.stats).toMatchObject({ filesScanned: 1, filesSkipped: 1 });
  });

  it("scans a branch through a RepositoryProvider", async () => {
    const provider = {
      listFiles: async () => ({
        entries: [
          { path: "src/app.ts", type: "file", size: 40, sha: "1" },
          { path: "src", type: "directory", size: null, sha: "2" },
        ],
        truncated: false,
      }),
      readFile: async () => ({
        path: "src/app.ts",
        sha: "1",
        size: 40,
        content: 'if (isFeatureEnabled("remote")) {}',
        truncated: false,
      }),
    } as unknown as RepositoryProvider;
    const source = new ProviderRepositorySource(
      provider,
      { provider: "github", installationId: "1" },
      { owner: "a", name: "b" },
      "main",
    );
    const report = await engine.scanRepository(source);
    expect(report.flags).toEqual([expect.objectContaining({ flagKey: "remote", references: 1 })]);
  });

  it("scans large files quickly (no catastrophic backtracking)", () => {
    const line =
      '  const value = someVeryLongNamespace.withNested.properties.andCalls().isFeatureEnabled("perf-flag") && !flags.other;\n';
    const src = `export class Big {\n  run() {\n${line.repeat(5000)}  }\n}\n`;
    const started = performance.now();
    const { detections } = engine.scanFile("big.ts", src);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(detections.filter((d) => d.flagKey === "perf-flag")).toHaveLength(5000);
  });
});
