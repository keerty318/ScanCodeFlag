// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DetectionEngine } from "@/domain/detection/engine";
import {
  classifyListed,
  coverageBuckets,
  languageOf,
  summarizeCoverage,
  type CoverageEntry,
} from "@/domain/scans/coverage";

const engine = new DetectionEngine();
const classify = (path: string, size: number | null = 100) => classifyListed(path, size, engine);

describe("classifyListed", () => {
  it("makes supported source files eligible", () => {
    expect(classify("src/app/page.tsx")).toEqual({ status: "eligible", language: "typescript" });
    expect(classify("service/app.py")).toEqual({ status: "eligible", language: "python" });
    expect(classify("index.html")).toEqual({ status: "eligible", language: "html" });
  });

  it("reads project configuration the code analysis needs (aliases, entry points), but never lockfiles", () => {
    expect(classify("tsconfig.json").status).toBe("eligible");
    expect(classify("packages/web/tsconfig.app.json").status).toBe("eligible");
    expect(classify("package.json").status).toBe("eligible");
    expect(classify("package-lock.json")).toMatchObject({
      status: "skipped",
      reason: "vendored_or_generated",
    });
    expect(classify("node_modules/x/package.json")).toMatchObject({
      status: "skipped",
      reason: "vendored_or_generated",
    });
  });

  it("never reads files that may hold secrets", () => {
    for (const p of [
      ".env",
      ".env.production",
      "config/.env.local",
      "certs/server.pem",
      "id_rsa",
      "keys/service.key",
    ]) {
      expect(classify(p), p).toMatchObject({ status: "skipped", reason: "possible_secret" });
    }
    expect(classify(".env.example").status).toBe("eligible");
  });

  it("gives a reason for every file it doesn't analyse", () => {
    expect(classify("public/logo.png")).toMatchObject({
      status: "skipped",
      reason: "binary_or_media",
    });
    expect(classify("dist/bundle.js")).toMatchObject({
      status: "skipped",
      reason: "vendored_or_generated",
    });
    expect(classify("venv/lib/site.py")).toMatchObject({
      status: "skipped",
      reason: "vendored_or_generated",
    });
    expect(classify("scripts/deploy.rb")).toMatchObject({
      status: "skipped",
      reason: "unsupported_language",
      language: "ruby",
    });
    expect(classify("README.md")).toMatchObject({
      status: "skipped",
      reason: "unsupported_language",
    });
    expect(classify("src/huge.ts", 5 * 1024 * 1024)).toMatchObject({
      status: "skipped",
      reason: "too_large",
    });
  });

  it("detects languages from extensions and shebangs", () => {
    expect(languageOf("bin/tool", "#!/usr/bin/env python3")).toBe("python");
    expect(languageOf("bin/run", "#!/usr/bin/env node")).toBe("javascript");
    expect(languageOf("Makefile")).toBe("build");
    expect(languageOf("data/blob.xyz")).toBe("other");
  });
});

describe("summarizeCoverage", () => {
  const entry = (
    path: string,
    status: CoverageEntry["status"],
    reason: CoverageEntry["reason"] = null,
    language = "typescript",
  ): CoverageEntry => ({ path, language, status, reason });

  it("counts every discovered file and is complete only without failures or truncation", () => {
    const entries = [
      entry("a.ts", "analyzed"),
      entry("b.ts", "analyzed"),
      entry(".env", "skipped", "possible_secret", "other"),
    ];
    const ok = summarizeCoverage(entries, 3, false);
    expect(ok).toMatchObject({
      discovered: 3,
      eligible: 2,
      analyzed: 2,
      skipped: 1,
      failed: 0,
      complete: true,
      byLanguage: { typescript: 2 },
    });
    expect(ok.byReason).toEqual({ "skipped:possible_secret": 1 });

    expect(
      summarizeCoverage([...entries, entry("c.ts", "failed", "parse_error")], 4, false),
    ).toMatchObject({ failed: 1, eligible: 3, complete: false });
    expect(summarizeCoverage(entries, 3, true).complete).toBe(false);
  });
});

describe("coverageBuckets", () => {
  const base = { discovered: 10, analyzed: 6, skipped: 3, failed: 1, byReason: { "skipped:unsupported_language": 2, "skipped:binary_or_media": 1, "failed:parse_error": 1 } };

  it("splits analysed files by depth and unsupported files from other skips", () => {
    expect(coverageBuckets({ ...base, byDepth: { full: 4, references: 1, flags_only: 1 } })).toEqual({
      discovered: 10,
      fullyAnalyzed: 4,
      partiallyAnalyzed: 2,
      unsupported: 2,
      skipped: 1,
      failed: 1,
    });
  });

  it("doesn't guess full vs partial for scans recorded before depths existed", () => {
    expect(coverageBuckets({ ...base, byDepth: {} })).toMatchObject({ fullyAnalyzed: null, partiallyAnalyzed: null });
    expect(coverageBuckets(base)).toMatchObject({ fullyAnalyzed: null, partiallyAnalyzed: null, unsupported: 2 });
  });
});
