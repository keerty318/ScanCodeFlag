import { describe, expect, it } from "vitest";
import { toSourceReferences } from "@/domain/analysis/to-finding";
import { DetectionEngine } from "@/domain/detection/engine";
import {
  FINDING_CLASSIFICATIONS,
  recommendationFor,
  sourceReferenceSchema,
} from "@/domain/models/finding";
import { stateReferenceSchema } from "@/domain/scans/artifacts";

/** References in test files are kept as test evidence, separately from production usage. */

const code = 'if (isFeatureEnabled("new_checkout")) run();\n';
const engine = new DetectionEngine();

describe("test evidence on references", () => {
  it.each([
    ["src/checkout.ts", false],
    ["src/checkout.test.ts", true],
    ["src/__tests__/checkout.ts", true],
    ["tests/e2e/checkout.spec.ts", true],
    ["app/test_checkout.py", true],
    ["pkg/checkout_test.go", true],
  ])("%s → inTest %s", (path, expected) => {
    const [detection] = engine.scanFile(
      path,
      path.endsWith(".py")
        ? 'if is_enabled("new_checkout"):\n  pass\n'
        : path.endsWith(".go")
          ? 'func f() {\n  if os.Getenv("FEATURE_NEW_CHECKOUT") == "true" {\n  }\n}\n'
          : code,
    ).detections;
    expect(detection?.inTest).toBe(expected);
  });

  it("carries the marker into stored finding references", () => {
    const refs = toSourceReferences([
      {
        sourceFile: "src/a.ts",
        lineNumber: 1,
        column: 5,
        codeSnippet: code,
        language: "typescript",
        detectionMethod: "generic:isFeatureEnabled",
        negated: false,
        conditionalKind: "if",
        inTest: false,
      },
      {
        sourceFile: "src/a.test.ts",
        lineNumber: 1,
        column: 5,
        codeSnippet: code,
        language: "typescript",
        detectionMethod: "generic:isFeatureEnabled",
        negated: false,
        conditionalKind: "if",
        inTest: true,
      },
    ]);
    const byPath = Object.fromEntries(refs.map((r) => [r.filePath, r.inTest]));
    expect(byPath).toEqual({ "src/a.ts": false, "src/a.test.ts": true });
  });

  it("reads records written before the field existed as production references", () => {
    const legacy = {
      filePath: "src/a.ts",
      line: 1,
      snippet: "x",
      language: "typescript",
      detectionMethod: "generic:x",
    };
    expect(sourceReferenceSchema.parse(legacy).inTest).toBe(false);
    const legacyState = {
      sourceFile: "src/a.ts",
      lineNumber: 1,
      column: 1,
      codeSnippet: "x",
      language: "typescript",
      detectionMethod: "generic:x",
      negated: false,
      conditionalKind: "if",
      confidence: 0.9,
    };
    expect(stateReferenceSchema.parse(legacyState).inTest).toBe(false);
  });
});

describe("KEEP / REVIEW / CLEANUP", () => {
  it("is derived from the stored classification for every value", () => {
    expect(FINDING_CLASSIFICATIONS.map((c) => [c, recommendationFor(c)])).toEqual([
      ["safe_to_remove", "CLEANUP"],
      ["review_required", "REVIEW"],
      ["keep", "KEEP"],
      ["false_positive", "KEEP"],
    ]);
  });
});
