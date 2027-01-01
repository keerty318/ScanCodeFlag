// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import { flagIdForKey } from "@/domain/data/ids";
import { InMemoryRepositorySource } from "@/domain/detection/sources";
import type { ScanReport } from "@/domain/detection/types";
import { flagStateDoc, flagStatesCollection } from "@/domain/scans/artifacts";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { DEFAULT_SETTINGS } from "@/domain/models/settings";
import { engineFromSettings } from "@/domain/detection/from-settings";
import { LocalDirectorySource } from "@/lib/detection/local-directory-source";
import { toFlagScanEvidence } from "@/lib/flags/scan-evidence";
import { actors, connectRepo, ORG, setup } from "../support/seed";

/**
 * tests/fixtures/sample-repos/flag-inventory holds known flags, duplicate
 * references, a dynamic key, configuration-only flags, a test reference,
 * generated code, a malformed config file, look-alike identifiers and a fake
 * secret. The expected inventory below is written by hand from the fixture.
 */

const DIR = "tests/fixtures/sample-repos/flag-inventory";
const FAKE_SECRET = "sk-test-FAKE";

async function fixtureFiles() {
  const files: Record<string, string> = {};
  for (const f of await new LocalDirectorySource(DIR).listFiles())
    files[f.path] = readFileSync(`${DIR}/${f.path}`, "utf8");
  return files;
}

describe("scanner on the flag-inventory fixture (organization default settings)", () => {
  let report: ScanReport;
  beforeAll(async () => {
    report = await engineFromSettings(DEFAULT_SETTINGS.scanning).scanRepository(
      new LocalDirectorySource(DIR),
    );
  });

  it("finds each referenced flag once, with every reference counted", () => {
    expect(report.flags.map((f) => [f.flagKey, f.references]).sort()).toEqual([
      ["FEATURE_DARK_MODE", 1],
      ["beta.search", 1],
      ["express_pay", 1],
      ["new_checkout", 4],
    ]);
  });

  it("records exact locations, language, method, condition and test evidence for references", () => {
    const refs = report.detections.map((d) => [
      d.flagKey,
      d.sourceFile,
      d.lineNumber,
      d.language,
      d.detectionMethod,
      d.conditionalBehavior.kind,
      d.inTest,
    ]);
    expect(refs).toEqual(
      expect.arrayContaining([
        ["new_checkout", "src/checkout.ts", 4, "typescript", "generic:flag-function", "if", false],
        ["new_checkout", "src/checkout.ts", 7, "typescript", "generic:flag-function", "if", false],
        [
          "new_checkout",
          "src/cart.ts",
          3,
          "typescript",
          "generic:flag-function",
          "assignment",
          false,
        ],
        [
          "new_checkout",
          "tests/checkout.test.ts",
          4,
          "typescript",
          "generic:flag-function",
          "argument",
          true,
        ],
        ["express_pay", "src/checkout.ts", 4, "typescript", "generic:flag-function", "if", false],
        ["beta.search", "src/search.ts", 4, "typescript", "launchdarkly:variation", "if", false],
        ["FEATURE_DARK_MODE", "src/theme.ts", 1, "typescript", "env:process-env", "ternary", false],
      ]),
    );
    expect(refs).toHaveLength(7);
  });

  it("keeps declarations apart from references, including configuration-only flags", () => {
    expect(
      report
        .declarations!.map((d) => [
          d.flagKey,
          d.sourceFile,
          d.lineNumber,
          d.format,
          d.provider,
          d.defaultValue,
        ])
        .sort(),
    ).toEqual([
      ["FEATURE_DARK_MODE", ".env.example", 4, "env", "env", true],
      ["holiday_promo", "config/app.yaml", 5, "yaml", "config", false],
      ["legacy_banner", "config/flags.json", 5, "json", "config", false],
      ["new_checkout", "config/flags.json", 4, "json", "config", true],
    ]);
    // Declared-only flags aren't counted as references.
    expect(report.flags.map((f) => f.flagKey)).not.toContain("legacy_banner");
  });

  it("relates flags read in the same condition", () => {
    expect(
      report.relations!.map((r) => [r.flagKey, r.relatedKey, r.sourceFile, r.lineNumber]).sort(),
    ).toEqual([
      ["express_pay", "new_checkout", "src/checkout.ts", 4],
      ["new_checkout", "express_pay", "src/checkout.ts", 4],
    ]);
  });

  it("reports dynamic keys as unresolved instead of guessing", () => {
    expect(report.unresolved.map((u) => [u.sourceFile, u.lineNumber, u.reason])).toEqual([
      ["src/cart.ts", 6, "dynamic-key"],
    ]);
  });

  it("detects the flag SDK from the dependency manifest", () => {
    expect(report.dependencies).toEqual([
      {
        provider: "launchdarkly",
        packageName: "@launchdarkly/node-server-sdk",
        version: "^9.4.0",
        manifest: "package.json",
      },
    ]);
  });

  it("ignores generated code, ordinary settings, look-alike identifiers and the malformed file", () => {
    const keys = [
      ...report.flags.map((f) => f.flagKey),
      ...report.declarations!.map((d) => d.flagKey),
    ];
    for (const notAFlag of [
      "generated_flag",
      "half_written",
      "debug",
      "DEBUG",
      "API_KEY",
      "API_URL",
      "verbose",
      "port",
      "isOpen",
      "featureCount",
      "toggle",
      "flagsOfTheWorld",
      "name",
    ]) {
      expect(keys, notAFlag).not.toContain(notAFlag);
    }
  });

  it("never includes the fake credential", () => {
    expect(JSON.stringify(report)).not.toContain(FAKE_SECRET);
  });
});

describe("scan pipeline persistence for the fixture", () => {
  it("stores the commit's declarations, references, relations and SDKs, and is idempotent", async () => {
    const files = await fixtureFiles();
    const { store, now } = setup();
    const queue = new InMemoryScanQueue();
    const sources = { open: async () => new InMemoryRepositorySource(files) };
    const services = createDomainServices(store, undefined, now, queue, sources);
    const repositoryId = await connectRepo(services);
    const worker = new ScanWorker({
      store,
      repos: services.repos,
      flags: services.flags,
      findings: services.findings,
      ports: defaultPipelinePorts(store, services.repos, sources, now),
      logger: new MemoryLogger(),
      now,
      config: { batchSize: 3 },
    });
    const runner = new ScanRunner(worker, queue);
    const run = async () => {
      const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
      await queue.drain((j) => runner.runStep(j), 500);
      return scanId;
    };

    const scanId = await run();
    const scan = (await services.repos.scans.get(ORG, scanId))!.data;
    // 10 source/config files plus package.json, which is read for the unused-code analysis (entry points).
    expect(scan).toMatchObject({ status: "completed", flagsDetected: 6, filesScanned: 11 });
    expect(scan.sdkDependencies).toEqual([expect.objectContaining({ provider: "launchdarkly" })]);
    expect(scan.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["MALFORMED_CONFIG", "DYNAMIC_REFERENCES"]),
    );

    const state = async (key: string) =>
      (await store.get(flagStateDoc(ORG, scanId, flagIdForKey(key))))!.data;
    const checkout = await state("new_checkout");
    expect(checkout.references).toHaveLength(4);
    expect(checkout.references.filter((r) => r.inTest)).toHaveLength(1);
    expect(checkout.declarations).toEqual([
      expect.objectContaining({
        sourceFile: "config/flags.json",
        lineNumber: 4,
        format: "json",
        defaultValue: true,
      }),
    ]);
    expect(checkout.related).toEqual([
      expect.objectContaining({
        relatedKey: "express_pay",
        kind: "same_condition",
        sourceFile: "src/checkout.ts",
        lineNumber: 4,
      }),
    ]);

    // A configuration-only flag becomes a flag with no references; without usage data it isn't
    // classified (unknown) instead of being called unused or stale.
    const banner = await state("legacy_banner");
    expect(banner.references).toEqual([]);
    expect(banner.declarations).toHaveLength(1);
    expect(banner.result?.classification).toBe("unknown");
    const flags = await store.query(orgCollection(ORG, "flags"));
    expect(flags.map((f) => f.data.key).sort()).toEqual([
      "FEATURE_DARK_MODE",
      "beta.search",
      "express_pay",
      "holiday_promo",
      "legacy_banner",
      "new_checkout",
    ]);
    expect(flags.find((f) => f.data.key === "legacy_banner")!.data.referenceCount).toBe(0);

    // What the flag page shows, read back through the same service call.
    const evidenceFor = async (key: string) => {
      const latest = (await services.flags.latestScanEvidence(ORG, flagIdForKey(key)))!;
      return toFlagScanEvidence(latest.scanId, latest.scan, latest.state);
    };
    const checkoutEvidence = await evidenceFor("new_checkout");
    expect(checkoutEvidence).toMatchObject({
      scanId,
      repositoryFullName: "acme/web",
      branch: "main",
      testReferenceCount: 1,
    });
    // Only generic patterns read new_checkout, and its declaration is generic config: provider unknown.
    expect(checkoutEvidence.providers).toEqual([]);
    expect(checkoutEvidence.references.map((r) => `${r.sourceFile}:${r.lineNumber}`)).toEqual([
      "src/cart.ts:3",
      "src/checkout.ts:4",
      "src/checkout.ts:7",
      "tests/checkout.test.ts:4",
    ]);
    expect((await evidenceFor("beta.search")).providers).toEqual([
      { id: "launchdarkly", label: "LaunchDarkly", via: "code" },
    ]);
    expect((await evidenceFor("FEATURE_DARK_MODE")).providers).toEqual([
      { id: "env", label: "Environment variable", via: "code" },
    ]);
    expect((await evidenceFor("legacy_banner")).references).toEqual([]);

    // A second scan of the same commit updates in place: same flags, no duplicates.
    const second = await run();
    expect((await store.query(orgCollection(ORG, "flags"))).length).toBe(6);
    expect((await store.query(flagStatesCollection(ORG, second))).length).toBe(6);
    expect((await state("new_checkout")).references).toHaveLength(4);

    expect(JSON.stringify([...store.docs.values()])).not.toContain(FAKE_SECRET);
  });
});
