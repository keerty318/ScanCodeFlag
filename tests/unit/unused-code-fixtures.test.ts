// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { summarizeFile } from "@/domain/code-analysis/analyzers";
import {
  analyzeRepository,
  globMatches,
  isSpecificGlob,
  type CodeFindingDraft,
} from "@/domain/code-analysis/cross-file";
import { isGlobRef, MAX_IMPORTS } from "@/domain/code-analysis/summary";

/**
 * Repository-wide analysis against real source fixtures with a hand-written
 * answer key (tests/fixtures/sample-repos/unused-code-*\/expected.json). The
 * production analyzers run unchanged on the files; the result must match the
 * key exactly: no missing and no extra findings.
 */

interface ExpectedFinding {
  kind: string;
  file: string;
  symbol: string | null;
  evidence: string;
  actionable: boolean;
  isUsed: false | null;
  referenceCount: number | null;
  relatedIncludes?: string;
}
interface AnswerKey {
  findings: ExpectedFinding[];
  mustNotBeFindings: { file: string; symbol: string | null }[];
  referenced: {
    file: string;
    name: string;
    referencedBy?: string;
    referenceCount: number | null;
  }[];
  limitationIncludes?: string;
}

const FIXTURES = join(__dirname, "..", "fixtures", "sample-repos");

function loadRepository(name: string): { files: Map<string, string>; key: AnswerKey } {
  const root = join(FIXTURES, name);
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.set(relative(root, full).split("\\").join("/"), readFileSync(full, "utf8"));
    }
  };
  walk(root);
  const key = JSON.parse(files.get("expected.json")!) as AnswerKey;
  files.delete("expected.json"); // the answer key isn't part of the analysed repository
  return { files, key };
}

function analyze(name: string) {
  const { files, key } = loadRepository(name);
  const before = new Map(files);
  const summaries = [...files].map(([path, text]) => summarizeFile(path, text));
  const result = analyzeRepository({ summaries, allPaths: [...files.keys()] });
  // Analysis never changes code.
  expect(files).toEqual(before);
  return { result, key };
}

const label = (f: { kind: string; filePath?: string; file?: string; symbol: string | null }) =>
  `${f.kind} ${f.filePath ?? f.file} ${f.symbol ?? "(file/block)"}`;

function checkAgainstKey(name: string) {
  const { result, key } = analyze(name);
  const actual = result.findings;

  // Exactly the expected findings: every expected one found, nothing extra.
  expect(actual.map(label).sort()).toEqual(key.findings.map(label).sort());

  for (const e of key.findings) {
    const f = actual.find(
      (a) => a.kind === e.kind && a.filePath === e.file && a.symbol === e.symbol,
    ) as CodeFindingDraft;
    expect({
      finding: label(f),
      evidence: f.evidence,
      actionable: f.actionable,
      isUsed: f.isUsed,
      referenceCount: f.referenceCount,
    }).toEqual({
      finding: label(e),
      evidence: e.evidence,
      actionable: e.actionable,
      isUsed: e.isUsed,
      referenceCount: e.referenceCount,
    });
    // isUsed=false only with strong evidence; a deletion is proposed only then.
    if (f.isUsed === false) expect(f.evidence).toBe("strong");
    if (f.actionable) expect(f.isUsed).toBe(false);
    if (e.relatedIncludes) expect(f.related.map((r) => r.path)).toContain(e.relatedIncludes);
  }

  for (const n of key.mustNotBeFindings) {
    expect(
      actual.filter((a) => a.filePath === n.file && a.symbol === n.symbol).map(label),
      `${n.file} ${n.symbol}`,
    ).toEqual([]);
  }

  for (const r of key.referenced) {
    const item = result.referenced.find((i) => i.filePath === r.file && i.itemName === r.name);
    expect(item, `referenced ${r.file} ${r.name}`).toBeDefined();
    expect(item!.isUsed).toBe(true);
    expect(item!.referenceCount).toBe(r.referenceCount);
    if (r.referencedBy) expect(item!.referencedBy).toContain(r.referencedBy);
  }

  if (key.limitationIncludes)
    expect(result.limitations.join(" ")).toContain(key.limitationIncludes);
  return result;
}

describe("unused-code analysis against real source fixtures (answer keys)", () => {
  it("static repository: used code is retained, defensible candidates are unused, framework and reflection cases stay undecided", () => {
    const result = checkAgainstKey("unused-code-static");
    expect(result.limitations).toEqual([]);
    // Answer-key metrics for the defensible (isUsed=false) class: every labelled one found, none wrong.
    const truth = new Set([
      "unused_import src/index.ts unusedHelper",
      "unused_declaration src/lib/money.ts legacyFormat",
      "unused_export src/lib/money.ts CURRENCY",
      "unreachable_code src/lib/greet.ts (file/block)",
      "unused_file src/orphan.ts (file/block)",
      "unused_export src/orphan.ts orphan",
    ]);
    const predicted = new Set(result.findings.filter((f) => f.isUsed === false).map(label));
    const tp = [...predicted].filter((p) => truth.has(p)).length;
    expect({ precision: tp / predicted.size, recall: tp / truth.size }).toEqual({
      precision: 1,
      recall: 1,
    });
  });

  it("dynamic repository: a computed import() keeps files and exports undecided, file-local evidence stays strong", () => {
    checkAgainstKey("unused-code-dynamic");
  });
});

describe("configuration globs", () => {
  it("recognizes glob strings", () => {
    expect(
      [
        "src/**/*.entity.ts",
        "dist/**/*.entity.js",
        "src/subscribers/*.ts",
        "*.controller.js",
      ].every(isGlobRef),
    ).toBe(true);
    expect(["*", "**", "./", "hello world", "a*b c", "src/index.ts"].some(isGlobRef)).toBe(false);
  });

  it("counts only globs that single out files, not whole-tree tooling scopes", () => {
    expect(
      [
        "src/**/*.entity.ts",
        "dist/**/*.entity.js",
        "src/subscribers/*.ts",
        "**/*.controller.ts",
        "src/handlers/*.{js,ts}",
      ].every(isSpecificGlob),
    ).toBe(true);
    expect(
      [
        "src/**/*",
        "./src/**/*.{js,ts,jsx,tsx}",
        "**/*.ts",
        "src/*.ts",
        "!src/**/*.entity.ts",
        "lib/**/*.js",
      ].some(isSpecificGlob),
    ).toBe(false);
  });

  it("matches from the root, from the referencing folder, and compiled-output globs against sources", () => {
    expect(
      globMatches("ormconfig.json", "dist/**/*.entity.js", "src/entities/user.entity.ts"),
    ).toBe(true);
    expect(
      globMatches("ormconfig.json", "src/subscribers/*.ts", "src/subscribers/audit-log.ts"),
    ).toBe(true);
    expect(globMatches("api/config.json", "./handlers/*.js", "api/handlers/order.ts")).toBe(true);
    expect(
      globMatches("ormconfig.json", "src/subscribers/*.ts", "src/subscribers/nested/deep.ts"),
    ).toBe(false);
    expect(globMatches("ormconfig.json", "dist/**/*.entity.js", "src/entities/user.ts")).toBe(
      false,
    );
  });
});

describe("large barrel files (import lists are never silently cut)", () => {
  const barrel = (n: number) => {
    const files: Record<string, string> = {
      "src/index.ts": 'import * as all from "./modules";\nconsole.log(all);\n',
    };
    const lines: string[] = [];
    for (let i = 0; i < n; i++) {
      files[`src/modules/m${i % 7}/f${i}.ts`] = `export const value${i} = ${i};\n`;
      lines.push(`export * from "./m${i % 7}/f${i}";`);
    }
    files["src/modules/index.ts"] = `${lines.join("\n")}\n`;
    const summaries = Object.entries(files).map(([p, t]) => summarizeFile(p, t));
    return { summaries, result: analyzeRepository({ summaries, allPaths: Object.keys(files) }) };
  };

  it("records every re-export of a 700-module barrel: no module looks unused", () => {
    const { result } = barrel(700);
    expect(result.findings.filter((f) => f.filePath.startsWith("src/modules/m"))).toEqual([]);
  });

  it("beyond the import cap, says so and never grades files or exports as strong", () => {
    const { summaries, result } = barrel(MAX_IMPORTS + 5);
    expect(summaries.find((s) => s.path === "src/modules/index.ts")).toMatchObject({
      importsTruncated: true,
    });
    expect(result.limitations.join(" ")).toContain("import more modules than the analysis records");
    const crossFile = result.findings.filter(
      (f) => f.kind === "unused_file" || f.kind === "unused_export",
    );
    expect(crossFile.length).toBeGreaterThan(0); // the unrecorded ones look unimported…
    expect(
      crossFile.filter((f) => f.evidence === "strong" || f.actionable || f.isUsed === false),
    ).toEqual([]); // …but are never proposed
  });
});
