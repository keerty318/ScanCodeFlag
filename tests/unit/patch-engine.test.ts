// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DiffService, parseUnifiedDiff } from "@/domain/patches/diff";
import { PatchGenerator } from "@/domain/patches/generator";
import { applyEdits, removeNewlyUnusedImports } from "@/domain/patches/imports";
import {
  evaluatePatchEligibility,
  type PatchEligibilityInput,
  type PatchPolicy,
} from "@/domain/patches/safety";
import { syntaxErrors } from "@/domain/patches/typescript-ast";
import type { FileTransformResult } from "@/domain/patches/types";
import { PatchValidationService } from "@/domain/patches/validation";

const generator = new PatchGenerator();
const run = (
  source: string,
  opts: { key?: string; value?: boolean; path?: string; publicApiPaths?: string[] } = {},
) =>
  generator.transformFile(opts.path ?? "src/app.ts", source, {
    flagKey: opts.key ?? "new_checkout",
    value: opts.value ?? true,
    publicApiPaths: opts.publicApiPaths ?? [],
  });
const lines = (...l: string[]) => l.join("\n") + "\n";
const codes = (r: FileTransformResult) => r.issues.map((i) => i.code);

// ================================================================ safe transformations

describe("safe transformations", () => {
  it("keeps the enabled branch of an if/else and removes the flag import (spec example)", () => {
    const r = run(
      lines(
        'import { isEnabled } from "./flags";',
        'import { newCheckout, oldCheckout } from "./checkout";',
        "",
        "export function checkout() {",
        '  if (isEnabled("new_checkout")) {',
        "    newCheckout();",
        "  } else {",
        "    oldCheckout();",
        "  }",
        "}",
      ),
    );
    expect(r.status).toBe("changed");
    expect(r.updated).toBe(
      lines(
        'import { newCheckout } from "./checkout";',
        "",
        "export function checkout() {",
        "  newCheckout();",
        "}",
      ),
    );
    expect(r.removedImports.sort()).toEqual(["isEnabled", "oldCheckout"]);
    expect(r.transformations).toMatchObject([{ rule: "if-statement", line: 5 }]);
  });

  it("removes a negated early return when the flag is on (spec example)", () => {
    const r = run(
      lines(
        "function flow() {",
        '  if (!isEnabled("legacy_flow")) {',
        "    return fallback();",
        "  }",
        "  continueFlow();",
        "}",
      ),
      { key: "legacy_flow" },
    );
    expect(r.updated).toBe(lines("function flow() {", "  continueFlow();", "}"));
  });

  it("keeps the else branch when the flag is permanently off", () => {
    const r = run(
      lines(
        'if (isEnabled("new_checkout")) {',
        "  newCheckout();",
        "} else {",
        "  oldCheckout();",
        "  audit();",
        "}",
      ),
      { value: false },
    );
    expect(r.updated).toBe(lines("oldCheckout();", "audit();"));
  });

  it("removes an if without else when its condition is false, and unwraps it when true", () => {
    const src = lines("a();", 'if (isEnabled("new_checkout")) {', "  b();", "}", "c();");
    expect(run(src, { value: false }).updated).toBe(lines("a();", "c();"));
    expect(run(src, { value: true }).updated).toBe(lines("a();", "b();", "c();"));
  });

  it("handles single-statement branches without braces", () => {
    expect(run(lines('if (isEnabled("new_checkout")) show();', "else hide();")).updated).toBe(
      lines("show();"),
    );
    expect(
      run(lines('if (isEnabled("new_checkout")) show();', "else hide();"), { value: false })
        .updated,
    ).toBe(lines("hide();"));
  });

  it("simplifies else-if chains without touching the other branches", () => {
    const src = lines(
      "if (admin) {",
      "  a();",
      '} else if (isEnabled("new_checkout")) {',
      "  b();",
      "} else {",
      "  c();",
      "}",
    );
    expect(run(src).updated).toBe(lines("if (admin) {", "  a();", "} else {", "  b();", "}"));
    expect(run(src, { value: false }).updated).toBe(
      lines("if (admin) {", "  a();", "} else {", "  c();", "}"),
    );
    const noElse = lines(
      "if (admin) {",
      "  a();",
      '} else if (isEnabled("new_checkout")) {',
      "  b();",
      "}",
    );
    expect(run(noElse, { value: false }).updated).toBe(lines("if (admin) {", "  a();", "}"));
  });

  it("resolves nested checks of the same flag across passes", () => {
    const src = lines(
      "function f() {",
      '  if (isEnabled("new_checkout")) {',
      '    if (!isEnabled("new_checkout")) {',
      "      never();",
      "    }",
      "    yes();",
      "  }",
      "}",
    );
    const r = run(src);
    expect(r.updated).toBe(lines("function f() {", "  yes();", "}"));
    expect(r.transformations).toHaveLength(2);
  });

  it("recognises negation, double negation, boolean comparisons and lookups", () => {
    expect(run(lines('if (isEnabled("new_checkout") === true) a(); else b();')).updated).toBe(
      lines("a();"),
    );
    expect(run(lines('if (isEnabled("new_checkout") !== true) a(); else b();')).updated).toBe(
      lines("b();"),
    );
    expect(run(lines('if (false === isEnabled("new_checkout")) a(); else b();')).updated).toBe(
      lines("b();"),
    );
    expect(run(lines('if (!!isEnabled("new_checkout")) a(); else b();')).updated).toBe(
      lines("a();"),
    );
    expect(run(lines('if ((isEnabled("new_checkout"))) a(); else b();')).updated).toBe(
      lines("a();"),
    );
    expect(run(lines('if (flags["new_checkout"]) a(); else b();')).updated).toBe(lines("a();"));
    expect(run(lines("if (featureFlags.new_checkout) a(); else b();")).updated).toBe(lines("a();"));
    expect(
      run(lines('if (ldClient.variation("new_checkout", user, false)) a(); else b();')).updated,
    ).toBe(lines("a();"));
    expect(run(lines('if (remoteConfig.getBoolean("new_checkout")) a(); else b();')).updated).toBe(
      lines("a();"),
    );
  });

  it("replaces ternaries, adding parentheses only when needed", () => {
    expect(run(lines('const label = isEnabled("new_checkout") ? "New" : "Old";')).updated).toBe(
      lines('const label = "New";'),
    );
    expect(run(lines('const label = !isEnabled("new_checkout") ? "New" : "Old";')).updated).toBe(
      lines('const label = "Old";'),
    );
    expect(run(lines('render(isEnabled("new_checkout") ? a || b : c);')).updated).toBe(
      lines("render(a || b);"),
    );
    expect(run(lines('const t = `x ${isEnabled("new_checkout") ? a || b : c}`;')).updated).toBe(
      lines("const t = `x ${(a || b)}`;"),
    );
  });

  it("replaces `flag && action` statements", () => {
    expect(run(lines('isEnabled("new_checkout") && track();')).updated).toBe(lines("track();"));
    expect(
      run(lines("a();", 'isEnabled("new_checkout") && track();', "b();"), { value: false }).updated,
    ).toBe(lines("a();", "b();"));
    expect(run(lines('!isEnabled("new_checkout") || track();')).updated).toBe(lines("track();"));
  });

  it("transforms JSX conditionals in TSX files", () => {
    const src = lines(
      "export function Page() {",
      "  return (",
      "    <main>",
      '      {isEnabled("new_checkout") && <NewBanner />}',
      '      {isEnabled("new_checkout") ? <New /> : <Old />}',
      "    </main>",
      "  );",
      "}",
    );
    expect(run(src, { path: "src/page.tsx" }).updated).toBe(
      lines(
        "export function Page() {",
        "  return (",
        "    <main>",
        "      {<NewBanner />}",
        "      {<New />}",
        "    </main>",
        "  );",
        "}",
      ),
    );
    expect(run(src, { path: "src/page.tsx", value: false }).updated).toBe(
      lines(
        "export function Page() {",
        "  return (",
        "    <main>",
        "      {<Old />}",
        "    </main>",
        "  );",
        "}",
      ),
    );
  });
});

// ================================================================ formatting preservation

describe("formatting preservation", () => {
  it("leaves everything outside the transformed statement byte-for-byte identical", () => {
    const before = lines("// header comment", "const   spaced = { a:1 };", "", "function f() {");
    const after = lines("}", "", "export default   spaced; // trailing");
    const src =
      before +
      lines('  if (isEnabled("new_checkout")) {', "    yes();", "  } else {", "    no();", "  }") +
      after;
    const r = run(src);
    expect(r.updated.startsWith(before)).toBe(true);
    expect(r.updated.endsWith(after)).toBe(true);
    expect(r.updated).toBe(before + lines("  yes();") + after);
  });

  it("keeps comments and blank lines inside the kept branch and re-indents it", () => {
    const src = lines(
      "function f() {",
      '  if (isEnabled("new_checkout")) {',
      "    // explain why",
      "    const total = sum(items);",
      "",
      "    pay(total);",
      "  }",
      "}",
    );
    expect(run(src).updated).toBe(
      lines(
        "function f() {",
        "  // explain why",
        "  const total = sum(items);",
        "",
        "  pay(total);",
        "}",
      ),
    );
  });

  it("preserves CRLF line endings and tab indentation", () => {
    const src = [
      "function f() {",
      '\tif (isEnabled("new_checkout")) {',
      "\t\tyes();",
      "\t} else {",
      "\t\tno();",
      "\t}",
      "}",
      "",
    ].join("\r\n");
    expect(run(src).updated).toBe(["function f() {", "\tyes();", "}", ""].join("\r\n"));
  });

  it("keeps the leading comment of a removed check (it is unrelated text)", () => {
    const src = lines(
      "// Remove after launch",
      'if (!isEnabled("new_checkout")) {',
      "  legacy();",
      "}",
      "next();",
    );
    expect(run(src).updated).toBe(lines("// Remove after launch", "next();"));
  });
});

// ================================================================ unused imports

describe("unused import removal", () => {
  it("removes only imports the cleanup made unused", () => {
    const src = lines(
      'import "./polyfill";',
      'import { isEnabled, track } from "./flags";',
      'import Legacy, { helper } from "./legacy";',
      'import { neverUsed } from "./unrelated";',
      'import type { Props } from "./types";',
      "",
      "export function f(p: Props) {",
      '  if (isEnabled("new_checkout")) {',
      "    track(p);",
      "  } else {",
      "    Legacy(helper);",
      "  }",
      "}",
    );
    const r = run(src);
    expect(r.updated).toBe(
      lines(
        'import "./polyfill";',
        'import { track } from "./flags";',
        'import { neverUsed } from "./unrelated";',
        'import type { Props } from "./types";',
        "",
        "export function f(p: Props) {",
        "  track(p);",
        "}",
      ),
    );
    expect(r.removedImports.sort()).toEqual(["Legacy", "helper", "isEnabled"]);
  });

  it("keeps re-exported names and default bindings that remain used", () => {
    const original = lines('import Old, { a, b } from "./m";', "export { a };", "Old(); a(); b();");
    const updated = lines('import Old, { a, b } from "./m";', "export { a };", "Old();");
    // b became unused and goes; a is re-exported, Old is still used: both stay.
    expect(removeNewlyUnusedImports("x.ts", original, updated)).toEqual({
      text: lines('import Old, { a } from "./m";', "export { a };", "Old();"),
      removed: ["b"],
    });
    // All named specifiers go while the default stays.
    expect(
      removeNewlyUnusedImports(
        "x.ts",
        lines('import Old, { b } from "./m";', "Old(); b();"),
        lines('import Old, { b } from "./m";', "Old();"),
      ).text,
    ).toBe(lines('import Old from "./m";', "Old();"));
  });

  it("removes the last named specifier with its comma", () => {
    const original = lines('import { a, b, c } from "./m";', "a(); b(); c();");
    expect(
      removeNewlyUnusedImports(
        "x.ts",
        original,
        lines('import { a, b, c } from "./m";', "a(); b();"),
      ).text,
    ).toBe(lines('import { a, b } from "./m";', "a(); b();"));
    expect(
      removeNewlyUnusedImports(
        "x.ts",
        original,
        lines('import { a, b, c } from "./m";', "a(); c();"),
      ).text,
    ).toBe(lines('import { a, c } from "./m";', "a(); c();"));
  });

  it("refuses overlapping edits", () => {
    expect(() =>
      applyEdits("abcdef", [
        { start: 0, end: 3, text: "" },
        { start: 2, end: 4, text: "" },
      ]),
    ).toThrow(/Overlapping/);
  });
});

// ================================================================ refusals (manual review)

describe("unsafe transformations are refused", () => {
  const unchanged = (r: FileTransformResult, src: string) => {
    expect(r.status).toBe("skipped");
    expect(r.updated).toBe(src);
  };

  it("dynamic flag names", () => {
    const src = lines(
      'if (isEnabled("new_checkout")) a();',
      "if (isEnabled(name)) b();",
      "if (isEnabled(`checkout_${v}`)) c();",
    );
    const r = run(src);
    unchanged(r, src);
    expect(codes(r)).toEqual(["DYNAMIC_FLAG_NAME", "DYNAMIC_FLAG_NAME"]);
    expect(r.issues.map((i) => i.line)).toEqual([2, 3]);
  });

  it("multiple unrelated conditions", () => {
    for (const cond of [
      'isEnabled("new_checkout") && user.beta',
      'user.admin || isEnabled("new_checkout")',
      'isEnabled("new_checkout") === "on"',
    ]) {
      const src = lines(`if (${cond}) a(); else b();`);
      const r = run(src);
      unchanged(r, src);
      expect(codes(r)).toEqual(["MULTIPLE_CONDITIONS"]);
    }
    expect(codes(run(lines('const x = isEnabled("new_checkout") && ready ? a : b;')))).toEqual([
      "MULTIPLE_CONDITIONS",
    ]);
  });

  it("references that aren't plain checks (aliases, arguments, returns, env vars)", () => {
    for (const src of [
      lines('const on = isEnabled("new_checkout");', "if (on) a();"),
      lines('track("new_checkout", isEnabled("new_checkout"));'),
      lines('function f() { return isEnabled("new_checkout"); }'),
      lines('const enabled = isEnabled("new_checkout") && extra;'),
    ]) {
      const r = run(src);
      unchanged(r, src);
      expect(codes(r).every((c) => c === "UNSUPPORTED_REFERENCE")).toBe(true);
    }
    const env = lines("if (process.env.FEATURE_NEW_CHECKOUT) a();");
    expect(codes(run(env, { key: "FEATURE_NEW_CHECKOUT" }))).toEqual(["UNSUPPORTED_REFERENCE"]);
  });

  it("never applies a partial cleanup to a file", () => {
    const src = lines(
      'if (isEnabled("new_checkout")) a(); else b();',
      'const alias = isEnabled("new_checkout");',
    );
    const r = run(src);
    unchanged(r, src);
    expect(r.transformations).toEqual([]);
  });

  it("parsing uncertainty", () => {
    const src = lines('if (isEnabled("new_checkout")) {', "  a(;", "}");
    const r = run(src);
    unchanged(r, src);
    expect(codes(r)).toEqual(["PARSE_ERROR"]);
  });

  it("public API impact: declaration files, configured paths and exported values", () => {
    const src = lines("export declare const x: typeof isEnabled;");
    expect(codes(run(src, { path: "types/flags.d.ts" }))).toEqual(["PUBLIC_API_IMPACT"]);
    expect(
      codes(
        run(lines('if (isEnabled("new_checkout")) a();'), {
          path: "src/public/api.ts",
          publicApiPaths: ["src/public/**"],
        }),
      ),
    ).toEqual(["PUBLIC_API_IMPACT"]);
    expect(codes(run(lines('export const LIMIT = isEnabled("new_checkout") ? 10 : 5;')))).toEqual([
      "PUBLIC_API_IMPACT",
    ]);
    expect(codes(run(lines('export default isEnabled("new_checkout") ? New : Old;')))).toEqual([
      "PUBLIC_API_IMPACT",
    ]);
    // Inside an exported function's body it's runtime behaviour, which is the point of the cleanup.
    expect(
      run(lines("export function f() {", '  return isEnabled("new_checkout") ? 10 : 5;', "}"))
        .status,
    ).toBe("changed");
  });

  it("would leave unreachable code", () => {
    const src = lines(
      "function flow() {",
      '  if (!isEnabled("legacy_flow")) {',
      "    return fallback();",
      "  }",
      "  continueFlow();",
      "}",
    );
    const r = run(src, { key: "legacy_flow", value: false });
    unchanged(r, src);
    expect(codes(r)).toEqual(["UNREACHABLE_CODE"]);
  });

  it("would redeclare a name in the enclosing scope", () => {
    const src = lines(
      "function f() {",
      "  const total = 1;",
      '  if (isEnabled("new_checkout")) {',
      "    const total = 2;",
      "    use(total);",
      "  }",
      "}",
    );
    expect(codes(run(src))).toEqual(["SCOPE_CONFLICT"]);
  });

  it("multi-line template literals that re-indenting would change", () => {
    const src = lines(
      "function f() {",
      '  if (isEnabled("new_checkout")) {',
      "    send(`line one",
      "    line two`);",
      "  }",
      "}",
    );
    expect(codes(run(src))).toEqual(["MULTILINE_TEMPLATE"]);
  });

  it("a check that is the body of another statement, unless one statement remains", () => {
    expect(
      codes(run(lines('for (const x of xs) if (isEnabled("new_checkout")) { a(x); b(x); }'))),
    ).toEqual(["NON_BLOCK_PARENT"]);
    expect(run(lines('for (const x of xs) if (isEnabled("new_checkout")) a(x);')).updated).toBe(
      lines("for (const x of xs) a(x);"),
    );
    expect(
      codes(
        run(lines('for (const x of xs) if (isEnabled("new_checkout")) a(x);'), { value: false }),
      ),
    ).toEqual(["NON_BLOCK_PARENT"]);
  });

  it("unsupported languages, unreadable and oversized files", () => {
    expect(
      codes(run(lines('if is_enabled("new_checkout"):', "    a()"), { path: "app/views.py" })),
    ).toEqual(["UNSUPPORTED_LANGUAGE"]);
    expect(
      codes(
        generator.transformFile("src/a.ts", null, {
          flagKey: "k",
          value: true,
          publicApiPaths: [],
        }),
      ),
    ).toEqual(["FILE_UNREADABLE"]);
    expect(codes(run("x".repeat(600 * 1024)))).toEqual(["FILE_TOO_LARGE"]);
  });

  it("reports files where the flag no longer appears as unchanged", () => {
    const r = run(lines("noFlagsHere();"));
    expect(r).toMatchObject({ status: "unchanged", issues: [{ code: "FLAG_NOT_FOUND" }] });
  });
});

// ================================================================ validation

describe("PatchValidationService", () => {
  const validator = new PatchValidationService();
  const differ = new DiffService();
  const check = (result: FileTransformResult, approved = [result.path]) =>
    validator.validateFile(
      result,
      differ.fileDiff(result.path, result.original, result.updated),
      new Set(approved),
      "new_checkout",
    );
  const result = (original: string, updated: string, path = "src/a.ts"): FileTransformResult => ({
    path,
    language: "typescript",
    status: "changed",
    original,
    updated,
    issues: [],
    transformations: [],
    removedImports: [],
  });

  it("passes every check for a generated transformation", () => {
    const r = run(
      lines(
        'import { isEnabled } from "./f";',
        'if (isEnabled("new_checkout")) {',
        "  a();",
        "} else {",
        "  b();",
        "}",
      ),
    );
    const checks = check(r);
    expect(checks.map((c) => [c.code, c.passed])).toEqual([
      ["APPROVED_FILE", true],
      ["SYNTAX_VALID", true],
      ["FLAG_REMOVED", true],
      ["NO_NEW_IDENTIFIERS", true],
      ["ONLY_REMOVALS", true],
      ["DIFF_NOT_EMPTY", true],
    ]);
    expect(validator.report(checks).passed).toBe(true);
  });

  it("fails files that weren't approved, don't parse, keep the flag, or add code", () => {
    const original = lines('if (isEnabled("new_checkout")) a();');
    const failed = (r: FileTransformResult, approved?: string[]) =>
      check(r, approved)
        .filter((c) => !c.passed)
        .map((c) => c.code);
    expect(failed(result(original, lines("a();")), [])).toEqual(["APPROVED_FILE"]);
    expect(failed(result(original, lines("a(;")))).toContain("SYNTAX_VALID");
    expect(failed(result(original, lines('a(); isEnabled("new_checkout");')))).toContain(
      "FLAG_REMOVED",
    );
    expect(failed(result(original, lines("a();", "stealSecrets();")))).toEqual(
      expect.arrayContaining(["NO_NEW_IDENTIFIERS", "ONLY_REMOVALS"]),
    );
    expect(failed(result(original, original))).toContain("DIFF_NOT_EMPTY");
    expect(validator.report([]).passed).toBe(false);
  });

  it("detects syntax errors precisely", () => {
    expect(syntaxErrors("a.ts", "const x = ;")[0]).toMatchObject({ line: 1 });
    expect(syntaxErrors("a.tsx", "const x = <div>{y}</div>;")).toEqual([]);
    expect(syntaxErrors("a.js", "export default function () { return 1 }")).toEqual([]);
  });
});

// ================================================================ diffs

describe("DiffService", () => {
  const differ = new DiffService();

  it("produces a git-style unified diff with stats and original line numbers", () => {
    const before = lines("a", "b", "c", "d", "e", "f", "g", "h");
    const after = lines("a", "b", "c", "D", "e", "f", "g", "h");
    const d = differ.fileDiff("src/x.ts", before, after);
    expect(d.text).toBe(
      [
        "diff --git a/src/x.ts b/src/x.ts",
        "--- a/src/x.ts",
        "+++ b/src/x.ts",
        "@@ -1,7 +1,7 @@",
        " a",
        " b",
        " c",
        "-d",
        "+D",
        " e",
        " f",
        " g",
        "",
      ].join("\n"),
    );
    expect(d).toMatchObject({ additions: 1, deletions: 1, removedLines: [4] });
  });

  it("returns an empty diff for identical files and combines files", () => {
    expect(differ.fileDiff("a.ts", "x\n", "x\n").text).toBe("");
    const combined = differ.combine([
      differ.fileDiff("a.ts", "1\n", "2\n"),
      differ.fileDiff("b.ts", "3\n", ""),
    ]);
    expect(parseUnifiedDiff(combined).map((f) => [f.path, f.additions, f.deletions])).toEqual([
      ["a.ts", 1, 1],
      ["b.ts", 0, 1],
    ]);
  });

  it("parses hunks with old and new line numbers", () => {
    const [file] = parseUnifiedDiff(
      differ.fileDiff("a.ts", lines("one", "two", "three"), lines("one", "three")).text,
    );
    expect(file!.hunks[0]!.lines).toEqual([
      { kind: "context", text: "one", oldNumber: 1, newNumber: 1 },
      { kind: "remove", text: "two", oldNumber: 2, newNumber: null },
      { kind: "context", text: "three", oldNumber: 3, newNumber: 2 },
    ]);
  });

  it("marks a missing trailing newline", () => {
    const [file] = parseUnifiedDiff(differ.fileDiff("a.ts", "a\nb", "a\n").text);
    expect(
      file!.hunks[0]!.lines.some((l) => l.kind === "meta" && l.text.includes("No newline")),
    ).toBe(true);
  });
});

// ================================================================ patch-level gates

describe("evaluatePatchEligibility", () => {
  const policy: PatchPolicy = {
    minConfidence: 0.8,
    minUsageWindowDays: 30,
    minEvaluations: 100,
    permanentStateRatio: 0.99,
  };
  const good: PatchEligibilityInput = {
    classification: "abandoned",
    status: "approved",
    confidence: 0.9,
    risk: "low",
    permanentState: "enabled",
    referenceCount: 2,
    storedReferenceCount: 2,
    usageSummary: {
      windowDays: 60,
      evaluationCount: 5000,
      environments: [
        { name: "production", evaluations: 4000, enabledEvaluations: 4000 },
        { name: "staging", evaluations: 1000, enabledEvaluations: 995 },
      ],
    },
    flagType: "release",
  };
  const blockers = (over: Partial<PatchEligibilityInput>) =>
    evaluatePatchEligibility({ ...good, ...over }, policy).blockers.map((b) => b.code);

  it("allows a well-evidenced, permanently-on flag and resolves the kept value", () => {
    expect(evaluatePatchEligibility(good, policy)).toEqual({ blockers: [], value: true });
    expect(
      evaluatePatchEligibility(
        {
          ...good,
          permanentState: "disabled",
          usageSummary: {
            ...good.usageSummary!,
            environments: [{ name: "production", evaluations: 500, enabledEvaluations: 0 }],
          },
        },
        policy,
      ),
    ).toEqual({ blockers: [], value: false });
  });

  it("blocks each unsafe condition", () => {
    expect(blockers({ classification: "active" })).toEqual(["NOT_ELIGIBLE_CLASSIFICATION"]);
    expect(blockers({ status: "ignored" })).toEqual(["FINDING_NOT_TRIAGED"]);
    expect(blockers({ confidence: 0.6 })).toEqual(["LOW_CONFIDENCE"]);
    expect(blockers({ risk: "high" })).toEqual(["HIGH_RISK"]);
    expect(blockers({ flagType: "kill_switch" })).toEqual(["PROTECTED_FLAG_TYPE"]);
    expect(blockers({ referenceCount: 0, storedReferenceCount: 0 })).toEqual([
      "NO_CODE_REFERENCES",
    ]);
    expect(blockers({ referenceCount: 80, storedReferenceCount: 50 })).toEqual([
      "REFERENCES_INCOMPLETE",
    ]);
    expect(blockers({ usageSummary: null })).toEqual(["INCOMPLETE_USAGE_DATA"]);
    expect(blockers({ usageSummary: { ...good.usageSummary!, windowDays: 10 } })).toEqual([
      "INCOMPLETE_USAGE_DATA",
    ]);
    expect(blockers({ usageSummary: { ...good.usageSummary!, evaluationCount: 50 } })).toEqual([
      "INCOMPLETE_USAGE_DATA",
    ]);
    expect(blockers({ permanentState: null })).toEqual(["UNKNOWN_FLAG_VALUE"]);
  });

  it("blocks conflicting environments", () => {
    const r = evaluatePatchEligibility(
      {
        ...good,
        usageSummary: {
          ...good.usageSummary!,
          environments: [
            { name: "production", evaluations: 4000, enabledEvaluations: 4000 },
            { name: "eu", evaluations: 100, enabledEvaluations: 40 },
          ],
        },
      },
      policy,
    );
    expect(r.value).toBeNull();
    expect(r.blockers).toEqual([
      {
        code: "CONFLICTING_ENVIRONMENTS",
        message: "eu serves a different value than production (ON).",
      },
    ]);
  });

  it("explains incomplete usage with the numbers", () => {
    const [b] = evaluatePatchEligibility(
      { ...good, usageSummary: { ...good.usageSummary!, windowDays: 12, evaluationCount: 40 } },
      policy,
    ).blockers;
    expect(b!.message).toBe(
      "Usage covers 12 days and 40 evaluations; automatic cleanup needs 30 days and 100 evaluations.",
    );
  });
});
