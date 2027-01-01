// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import type { CodeFinding, Scan } from "@/domain/models";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { fileCoverageCollection } from "@/domain/scans/artifacts";
import { createDomainServices } from "@/domain/services";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { verifyInstallationAccess } from "@/lib/integrations/github/install-flow";
import { MemoryDataStore } from "../support/memory-data-store";
import { MemoryFileStore } from "../support/memory-file-store";
import { actors, ORG, setup } from "../support/seed";
import { parseCsv } from "../support/csv";
import { simulatedGitHub } from "../support/simulated-github";

/**
 * A controlled repository with known answers, scanned end to end by the real
 * pipeline (simulated GitHub API only). It checks discovery and coverage,
 * findings for every supported construct, that referenced code is preserved,
 * that uncertainty is reported, the CSV, and what is persisted.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sim: ReturnType<typeof simulatedGitHub>;
let provider: RepositoryProvider;
let store: MemoryDataStore;

vi.mock("@/lib/integrations/registry", () => ({
  getRepositoryProvider: () => provider,
  isProviderConfigured: () => true,
}));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));
const { githubSources } = await import("@/lib/scans");

const REPO: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true }),
  "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }',
  // JavaScript/TypeScript, nested, with cross-file references through an alias.
  "src/index.ts":
    'import { checkout } from "@/features/checkout/flow";\nimport { formatPrice } from "./lib/money";\nimport { flags, legacy } from "./lib/flags";\nconsole.log(checkout(), formatPrice(1), legacy);\nif (flags.dark_mode) document.body.classList.add("dark");\n',
  "src/features/checkout/flow.ts": [
    'import { isFeatureEnabled } from "../../lib/flags";',
    'import { unusedThing } from "../../lib/money";',
    "",
    "export function checkout() {",
    '  if (isFeatureEnabled("new_checkout")) {',
    '    return "v2";',
    "  }",
    '  return "v1";',
    "}",
    "",
    "function oldCheckout() {",
    '  return "v0";',
    "}",
    "",
  ].join("\n"),
  "src/lib/money.ts":
    "export const formatPrice = (n: number) => `$${n}`;\nexport const unusedThing = 1;\nexport function neverImported() {\n  return 0;\n}\n",
  "src/lib/flags.ts":
    'export const isFeatureEnabled = (k: string) => k.length > 0;\nexport const flags = { dark_mode: true };\nexport const legacy = process.env.FEATURE_LEGACY_BANNER === "true";\n',
  "src/lib/orphan.ts": "export const orphan = () => 1;\n",
  "src/app/settings/page.tsx": "export default function Page() {\n  return null;\n}\n",
  "src/broken.ts": "export function (",
  // Python, nested, with a settings-based reference and a dynamic loader.
  "service/__init__.py": "",
  "service/app.py":
    "import os\nfrom service.billing import charge\n\ndef main():\n    return charge(os.getenv('AMOUNT'))\n\nif __name__ == '__main__':\n    main()\n",
  "service/billing.py":
    "import json\n\ndef charge(amount):\n    return amount\n\ndef _unused_private():\n    return None\n",
  "service/plugins_loader.py":
    "import importlib\n\ndef load(name):\n    return importlib.import_module(name)\n",
  "service/legacy_report.py": "def report():\n    return 'old'\n",
  // Not analysed: other languages, secrets, binaries, vendored code.
  "README.md": "# Shop\n",
  "styles/site.css": "body { color: red; }\n",
  // A static page: an event handler and a classic script sharing the page's global scope.
  "site/index.html": '<html><body><button onclick="openMenu()">Menu</button><script src="app.js"></script></body></html>\n',
  "site/app.js": "function openMenu() {\n  const unusedLocal = 1;\n  return 2;\n}\n\nfunction neverCalled() {\n  return 3;\n}\n",
  "scripts/deploy.rb": "puts 'deploy'\n",
  ".env": "API_KEY=sk-should-never-be-read\n",
  "certs/server.pem": "-----BEGIN PRIVATE KEY-----\n",
  "public/logo.png": "PNG",
  "node_modules/left-pad/index.js": "module.exports = 1;\n",
  "dist/bundle.js": "var x=1;\n",
};

let services: ReturnType<typeof createDomainServices>;
let files: MemoryFileStore;
let scanId = "";
let scan: Scan;
let findings: (CodeFinding & { id: string })[] = [];

beforeAll(async () => {
  sim = simulatedGitHub();
  sim.world.repos.get("ada-gh/shop")!.files = { ...REPO };
  const auth = new GitHubAppAuth({
    appId: "1234",
    privateKey,
    apiUrl: "https://api.github.com",
    fetchImpl: sim.fetchImpl,
  });
  provider = new GitHubRepositoryProvider({
    apiUrl: "https://api.github.com",
    auth,
    fetchImpl: sim.fetchImpl,
    sleep: async () => undefined,
  });
  let t = Date.parse("2026-03-01T12:00:00Z");
  const seeded = setup(() => new Date((t += 1000)));
  store = seeded.store;
  files = new MemoryFileStore();
  const queue = new InMemoryScanQueue();
  services = createDomainServices(store, files, seeded.now, queue, githubSources);
  const integrations = new IntegrationService(
    store,
    services.repos,
    services.repositories,
    () => provider,
  );
  const runner = new ScanRunner(
    new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, null, files),
      logger: new MemoryLogger(),
      now: seeded.now,
    }),
    queue,
  );
  const user = await verifyInstallationAccess(
    {
      webUrl: "https://github.com",
      apiUrl: "https://api.github.com",
      clientId: "Iv1.app",
      clientSecret: "s",
      fetchImpl: sim.fetchImpl,
    },
    "code-ada",
    "111",
  );
  await integrations.completeGitHubInstallation(actors.admin, ORG, "111", user);
  const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, {
    owner: "ada-gh",
    name: "shop",
  });
  scanId = (await services.scans.start(actors.maintainer, ORG, { repositoryId })).scanId;
  await queue.drain((job) => runner.runStep(job), 500);
  scan = (await services.repos.scans.get(ORG, scanId))!.data;
  findings = (await store.query(orgCollection(ORG, "codeFindings"))).map((d) => ({
    id: d.id,
    ...(d.data as CodeFinding),
  }));
});

const find = (kind: string, symbol: string | null, file?: string) =>
  findings.find((f) => f.kind === kind && f.symbol === symbol && (!file || f.filePath === file));

describe("discovery and coverage", () => {
  it("accounts for every file, with a reason for each one not analysed, and says the scan was partial", () => {
    expect(scan.coverage).toMatchObject({
      discovered: Object.keys(REPO).length,
      listingTruncated: false,
      complete: false,
    });
    const c = scan.coverage!;
    expect(c.discovered).toBe(c.skipped + c.eligible);
    expect(c.eligible).toBe(c.analyzed + c.failed);
    expect(c.byReason).toMatchObject({
      "skipped:possible_secret": 2, // .env and the private key: never read
      "skipped:binary_or_media": 1,
      "skipped:vendored_or_generated": 2,
      "skipped:unsupported_language": 2, // README.md, deploy.rb (site.css is parsed: file-level analysis)
      "failed:parse_error": 1, // src/broken.ts
    });
    // Analysed files per language (src/broken.ts failed, so it is not counted).
    expect(c.byLanguage).toMatchObject({ typescript: 6, python: 5, json: 2, css: 1, html: 1, javascript: 1 });
    // Reading a file isn't analysing it: each analysed file says how deeply.
    expect(c.byDepth).toEqual({ full: 13, file_level: 1, references: 2 });
    // A failed file means partial coverage: never reported as a complete scan.
    expect(scan.status).toBe("partially_completed");
    expect(scan.warnings.map((w) => w.code)).toContain("PARTIAL_COVERAGE");
  });

  it("records the reason per file", async () => {
    const entries = (await store.query(fileCoverageCollection(ORG, scanId))).flatMap(
      (d) => d.data.entries,
    );
    expect(entries.find((e) => e.path === ".env")).toMatchObject({
      status: "skipped",
      reason: "possible_secret",
    });
    expect(entries.find((e) => e.path === "src/broken.ts")).toMatchObject({
      status: "failed",
      reason: "parse_error",
    });
    expect(entries.find((e) => e.path === "scripts/deploy.rb")).toMatchObject({
      status: "skipped",
      reason: "unsupported_language",
      language: "ruby",
    });
    expect(entries.find((e) => e.path === "service/app.py")).toMatchObject({
      status: "analyzed",
      language: "python",
    });
    // The secret was never fetched from GitHub.
    expect(sim.world.calls.some((c) => c.path.includes("/contents/.env"))).toBe(false);
  });
});

describe("findings from the real analyzers", () => {
  it("finds the known unused code and preserves referenced code", () => {
    expect(find("unused_import", "unusedThing")).toMatchObject({
      language: "typescript",
      usageStatus: "confirmed_unused",
      actionable: true,
    });
    expect(find("unused_declaration", "oldCheckout")).toMatchObject({
      usageStatus: "confirmed_unused",
      actionable: true,
      startLine: 11,
      endLine: 13,
    });
    expect(find("unused_import", "json")).toMatchObject({
      language: "python",
      usageStatus: "confirmed_unused",
      actionable: false,
    });
    expect(find("unused_declaration", "_unused_private")).toMatchObject({
      language: "python",
      actionable: false,
    });
    // Referenced code is never reported.
    expect(find("unused_export", "formatPrice")).toBeUndefined();
    expect(find("unused_export", "checkout")).toBeUndefined(); // imported through the tsconfig "@/" alias
    // Imported only by an import that is itself unused: reported, but never deleted before that import.
    expect(find("unused_export", "unusedThing")).toMatchObject({
      actionable: false,
      reasons: [expect.objectContaining({ code: "IMPORTED_BUT_UNUSED" })],
    });
    expect(find("unused_export", "main")).toBeUndefined(); // Python: used by its own __main__ guard
    expect(find("unused_file", null, "src/lib/money.ts")).toBeUndefined();
    expect(find("unused_file", null, "service/billing.py")).toBeUndefined();
    // Convention / entry files aren't unused files.
    expect(find("unused_file", null, "src/app/settings/page.tsx")).toBeUndefined();
    expect(find("unused_file", null, "service/app.py")).toBeUndefined();
  });

  it("reports uncertainty instead of guessing when code can be loaded dynamically", () => {
    // service/plugins_loader.py loads modules by name: unused files and exports can't be proven unused.
    expect(scan.codeAnalysis!.limitations.join(" ")).toMatch(/computed name/);
    expect(find("unused_file", null, "service/legacy_report.py")).toMatchObject({
      actionable: false,
    });
    expect(find("unused_file", null, "src/lib/orphan.ts")).toMatchObject({ actionable: false });
    expect(find("unused_export", "neverImported")).toMatchObject({
      actionable: false,
      evidence: "weak",
      usageStatus: "unable_to_determine",
      isReferenced: "unknown",
    });
    // The broken file is reported as failed, never analysed for removal.
    expect(findings.some((f) => f.filePath === "src/broken.ts")).toBe(false);
  });

  it("detects feature flags with different reference patterns", async () => {
    const flags = (await store.query(orgCollection(ORG, "flags")))
      .map((d) => (d.data as { key: string }).key)
      .sort();
    expect(flags).toEqual(
      expect.arrayContaining(["new_checkout", "dark_mode", "FEATURE_LEGACY_BANNER"]),
    );
  });
});

describe("CSV report", () => {
  const rowsOf = async () => {
    const report = await services.reports.scanCsv(actors.viewer, ORG, scanId);
    return { report, rows: parseCsv(report.csv) };
  };
  const row = (rows: Record<string, string>[], symbolName: string, filePath: string) => rows.find((r) => r.symbolName === symbolName && r.filePath === filePath);

  it("lists retained, potentially unused and review-only items with real values", async () => {
    const { report, rows } = await rowsOf();
    expect(report.csv.startsWith("\uFEFF")).toBe(true);
    expect(row(rows, "oldCheckout", "src/features/checkout/flow.ts")).toMatchObject({ symbolType: "function", lineNumber: "11", isUsed: "false", usageStatus: "confirmed_unused", referenceCount: "0" });
    expect(Number(row(rows, "oldCheckout", "src/features/checkout/flow.ts")!.confidence)).toBeGreaterThanOrEqual(0.75);
    expect(row(rows, "json", "service/billing.py")).toMatchObject({ symbolType: "import", lineNumber: "1", usageStatus: "confirmed_unused", removalStatus: "requires_review" });
    // Weak evidence: never "false".
    expect(row(rows, "neverImported", "src/lib/money.ts")).toMatchObject({ symbolType: "function", lineNumber: "3", isUsed: "unknown", usageStatus: "unable_to_determine" });
    expect(row(rows, "formatPrice", "src/lib/money.ts")).toMatchObject({ symbolType: "variable", isUsed: "true", usageStatus: "referenced", referencedBy: "src/index.ts", deletionRisk: "high", recommendedAction: "keep", reviewStatus: "not_applicable", removalStatus: "retained" });
    // Only the files that import a name are listed as its users; the file lists all its importers.
    expect(row(rows, "money.ts", "src/lib/money.ts")).toMatchObject({ symbolType: "file", lineNumber: "", isUsed: "true", referenceCount: "2", referencedBy: "src/features/checkout/flow.ts; src/index.ts" });
    expect(row(rows, "new_checkout", "src/features/checkout/flow.ts")).toMatchObject({ symbolType: "feature_flag", lineNumber: "5", isUsed: "true", usageStatus: "referenced" });
    // Every row comes from this repository and scan; the first states the scan's status.
    expect(rows).toHaveLength(report.rows);
    expect(rows.every((r) => r.scanId === scanId && r.repositoryName === "ada-gh/shop" && r.branch === "main")).toBe(true);
    expect(rows[0]).toMatchObject({ symbolType: "scan", symbolName: expect.stringMatching(/completed/) });
    expect(report.csv).not.toContain("sk-should-never-be-read");
  });

  it("includes the HTML/JavaScript and CSS results with their usage statuses", async () => {
    const { rows } = await rowsOf();
    expect(row(rows, "openMenu", "site/app.js")).toMatchObject({ symbolType: "function", lineNumber: "1", isUsed: "true", usageStatus: "referenced", referencedBy: "site/index.html" });
    expect(row(rows, "neverCalled", "site/app.js")).toMatchObject({ symbolType: "function", lineNumber: "6", usageStatus: "potentially_unused" });
    expect(row(rows, "unusedLocal", "site/app.js")).toMatchObject({ symbolType: "variable", lineNumber: "2", isUsed: "false", usageStatus: "confirmed_unused", removalStatus: "requires_review" });
    expect(["unable_to_determine", "potentially_unused"]).toContain(row(rows, "site.css", "styles/site.css")!.usageStatus);
  });
});

describe("HTML pages and classic scripts (persisted)", () => {
  it("stores findings for globals nothing uses and compiler-confirmed unused locals, and keeps what pages use", () => {
    expect(find("unused_file", null, "site/app.js")).toBeUndefined(); // loaded by site/index.html
    expect(find("unused_declaration", "openMenu")).toBeUndefined(); // onclick=\"openMenu()\"
    // src/broken.ts can't be parsed, so the names it uses are unknown: reported, but review-only.
    expect(find("unused_declaration", "neverCalled")).toMatchObject({ rule: "javascript.unused-global", filePath: "site/app.js", evidence: "moderate", actionable: false, usageStatus: "potentially_unused", scanId });
    expect(find("unused_declaration", "neverCalled")!.reviewOnlyReason).toContain("src/broken.ts couldn't be parsed");
    expect(find("unused_declaration", "unusedLocal")).toMatchObject({ rule: "javascript.unused-local-variable", usageStatus: "confirmed_unused", actionable: false });
    expect(find("unused_file", null, "styles/site.css")).toMatchObject({ language: "css", rule: "css.file-not-referenced", actionable: false });
    // Nothing about HTML being skipped: only real limitations are reported.
    expect(scan.codeAnalysis!.limitations.join(" ")).not.toMatch(/HTML file\(s\)/);
    expect(scan.codeAnalysis!.byLanguage).toMatchObject({ html: 1, css: 1, javascript: 1 });
  });
});
