// @vitest-environment node
import { describe, expect, it } from "vitest";
import { engineFromSettings } from "@/domain/detection/from-settings";
import { DEFAULT_SETTINGS } from "@/domain/models";
import { CliUsageError, formatReport, parseScanArgs } from "@/lib/detection/cli";

describe("scan CLI arguments", () => {
  it("parses options", () => {
    expect(
      parseScanArgs([
        "./repo",
        "--json",
        "--min-confidence=0.7",
        "--function=checkFlag",
        "--pattern=ann=@Flag\\((?<key>\\w+)\\)",
        "--exclude=**/gen/**",
      ]),
    ).toEqual({
      directory: "./repo",
      json: true,
      minConfidence: 0.7,
      functionNames: ["checkFlag"],
      patterns: [{ name: "ann", regex: "@Flag\\((?<key>\\w+)\\)" }],
      include: [],
      exclude: ["**/gen/**"],
    });
    expect(parseScanArgs(["--help"])).toBe("help");
  });

  it.each([
    [[]],
    [["--min-confidence=2", "x"]],
    [["--pattern=noequals", "x"]],
    [["--nope", "x"]],
    [["a", "b"]],
  ])("rejects %j", (argv) => {
    expect(() => parseScanArgs(argv)).toThrow(CliUsageError);
  });

  it("formats a readable report", () => {
    const text = formatReport({
      detections: [
        {
          flagKey: "a",
          sourceFile: "src/x.ts",
          lineNumber: 3,
          column: 7,
          codeSnippet: 'if (isFeatureEnabled("a")) {',
          language: "typescript",
          detectionMethod: "generic:flag-function",
          surroundingFunction: "run",
          surroundingClass: "App",
          conditionalBehavior: { kind: "if", negated: true, hasElse: false },
          inTest: false,
          references: 1,
          confidence: 0.88,
        },
      ],
      flags: [
        {
          flagKey: "a",
          references: 1,
          files: ["src/x.ts"],
          languages: ["typescript"],
          detectionMethods: ["generic:flag-function"],
          maxConfidence: 0.88,
        },
      ],
      unresolved: [
        {
          sourceFile: "src/y.ts",
          lineNumber: 9,
          codeSnippet: "isFeatureEnabled(name)",
          language: "typescript",
          detectionMethod: "generic:flag-function",
          reason: "dynamic-key",
        },
      ],
      stats: { filesScanned: 2, filesSkipped: 0, bytesScanned: 2048, durationMs: 5 },
    });
    expect(text).toContain("Found 1 flags in 1 references");
    expect(text).toContain("src/x.ts:3:7  generic:flag-function !if  in App.run  [0.88]");
    expect(text).toContain("src/y.ts:9  dynamic-key  isFeatureEnabled(name)");
  });
});

describe("engineFromSettings", () => {
  it("applies organization scanning settings (globs and extra SDK helpers)", () => {
    const engine = engineFromSettings({
      ...DEFAULT_SETTINGS.scanning,
      sdkFunctionNames: [...DEFAULT_SETTINGS.scanning.sdkFunctionNames, "checkToggle"],
      excludeGlobs: ["**/legacy/**"],
    });
    expect(engine.shouldScan("src/app.ts")).toBe(true);
    expect(engine.shouldScan("src/legacy/app.ts")).toBe(false);
    expect(engine.shouldScan("README.md")).toBe(false);
    expect(
      engine.scanFile("src/app.ts", 'checkToggle("org-specific")').detections[0],
    ).toMatchObject({
      flagKey: "org-specific",
      detectionMethod: "custom:function",
    });
  });
});
