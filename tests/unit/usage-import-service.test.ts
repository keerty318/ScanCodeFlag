import { beforeEach, describe, expect, it } from "vitest";
import { usageAggregatesCollection } from "@/domain/data/collections";
import { createDomainServices } from "@/domain/services";
import { USAGE_COLUMNS } from "@/domain/usage/usage-row";
import { firestoreUsageLoader } from "@/domain/scans/defaults";
import { repositoryIdFor } from "@/domain/data/ids";
import { MemoryDataStore } from "../support/memory-data-store";
import { actors, ORG, setup } from "../support/seed";

const NOW = new Date("2026-03-10T12:00:00Z");
const CSV = [
  USAGE_COLUMNS.join(","),
  ",acme/web,checkout.v2,2026-03-01T12:00:00Z,production,user-1,true,10,sdk,",
  ",acme/web,checkout.v2,2026-03-08T12:00:00Z,production,user-2,false,5,sdk,",
  ",,search.beta,2026-03-02,staging,user-1,true,1,sdk,",
  ",,bad key,2026-03-02,staging,,true,1,,",
].join("\n");

let ctx: ReturnType<typeof setup>;
let services: ReturnType<typeof createDomainServices>;
let store: MemoryDataStore;

beforeEach(async () => {
  ctx = setup(() => NOW);
  store = ctx.store;
  services = createDomainServices(store, null, () => NOW);
  await services.repositories.connect(actors.admin, ORG, {
    provider: "github",
    owner: "acme",
    name: "web",
  });
});

const expectCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

const bytesOf = (text: string) => new TextEncoder().encode(text);

async function uploadAndProcess(
  text = CSV,
  declared = { fileName: "usage.csv", contentType: "text/csv" },
) {
  const result = await services.usageImports.importFile(actors.maintainer, ORG, { ...declared, bytes: bytesOf(text) });
  const record = (await services.repos.usageImports.get(ORG, result.importId))!.data;
  return { created: { importId: result.importId }, result, record };
}

describe("importFile: validation before anything is recorded", () => {
  it("never uses the file name for anything but a sanitised display name, and stores no file", async () => {
    const { result } = await uploadAndProcess(CSV, { fileName: "../../other-org/evil.csv", contentType: "application/vnd.ms-excel" });
    const record = (await services.repos.usageImports.get(ORG, result.importId))!.data;
    expect(record).toMatchObject({
      format: "csv",
      fileName: "evil.csv",
      organizationId: ORG,
      uploadedBy: "maint",
      storagePath: null,
      contentType: "text/csv",
      sizeBytes: bytesOf(CSV).length,
    });
  });

  it("rejects unsupported types, empty or oversize files and non-maintainers, recording nothing", async () => {
    await expectCode(services.usageImports.importFile(actors.maintainer, ORG, { fileName: "x.exe", contentType: "application/octet-stream", bytes: bytesOf("a") }), "invalid-argument");
    await expectCode(services.usageImports.importFile(actors.maintainer, ORG, { fileName: "x.csv", contentType: "text/csv", bytes: new Uint8Array(11 * 1024 * 1024) }), "invalid-argument");
    await expectCode(services.usageImports.importFile(actors.maintainer, ORG, { fileName: "x.csv", contentType: "text/csv", bytes: new Uint8Array() }), "invalid-argument");
    await expectCode(services.usageImports.importFile(actors.viewer, ORG, { fileName: "x.csv", contentType: "text/csv", bytes: bytesOf(CSV) }), "permission-denied");
    await expectCode(services.usageImports.importFile(actors.maintainer, ORG, { fileName: "x.csv", contentType: "text/csv", bytes: "not bytes" }), "invalid-argument");
    expect([...store.docs.keys()].filter((k) => k.includes("/usageImports/"))).toHaveLength(0);
  });
});

describe("importFile: processing in memory", () => {
  it("validates rows, stores counts, errors and aggregates, and updates flags; the raw file is never persisted", async () => {
    const { created, result, record } = await uploadAndProcess();
    expect(result).toMatchObject({
      status: "completed",
      totalRows: 4,
      validRows: 3,
      invalidRows: 1,
    });
    expect(record).toMatchObject({
      status: "completed",
      totalRows: 4,
      validRows: 3,
      invalidRows: 1,
      flagCount: 2,
      aggregateCount: 2,
    });
    expect(record.errors).toEqual([expect.objectContaining({ row: 5, field: "flagKey" })]);
    expect(record.completedAt).toBeInstanceOf(Date);
    // Observation period of the valid rows (the invalid row doesn't count).
    expect(record.observedFrom).toEqual(new Date("2026-03-01T12:00:00Z"));
    expect(record.observedTo).toEqual(new Date("2026-03-08T12:00:00Z"));

    const aggregates = await store.query(usageAggregatesCollection(ORG, created.importId));
    const checkout = aggregates.find((a) => a.data.flagKey === "checkout.v2")!.data;
    expect(checkout).toMatchObject({
      evaluations: 15,
      enabledEvaluations: 10,
      disabledEvaluations: 5,
      uniqueActors: 2,
      environment: "production",
    });
    expect(JSON.stringify([...store.docs.values()])).not.toContain("user-1");

    const flag = (await services.repos.flags.getByKey(ORG, "checkout.v2"))!.data;
    expect(flag).toMatchObject({ source: "import", environments: ["production"] });
    expect(flag.lastUsageDate?.toISOString()).toBe("2026-03-08T12:00:00.000Z");

    // Only aggregates and row errors persist: no raw rows, no file contents.
    expect(JSON.stringify([...store.docs.values()])).not.toContain("2026-03-01T12:00:00Z,production");
  });

  it("fails binary or non-UTF-8 content with a clear error, whatever the declared type", async () => {
    const binary = await uploadAndProcess("flagKey\u0000timestamp\n");
    expect(binary.record).toMatchObject({ status: "failed", error: { code: "binary" } });
    const latin1 = await services.usageImports.importFile(actors.maintainer, ORG, { fileName: "l.csv", contentType: "text/csv", bytes: new Uint8Array([0x66, 0xe9, 0x0a]) });
    expect((await services.repos.usageImports.get(ORG, latin1.importId))!.data).toMatchObject({ status: "failed", error: { code: "encoding" } });
  });

  it("fails file-level problems with a clear error", async () => {
    const { record } = await uploadAndProcess("flagKey,timestamp\na,2026-01-01\n");
    expect(record).toMatchObject({ status: "failed", error: { code: "missing_columns" } });
  });

  it("fails when no row is valid, keeping row errors", async () => {
    const { record } = await uploadAndProcess(
      `${USAGE_COLUMNS.join(",")}\n,,bad key,nope,prod,,maybe,,,\n`,
    );
    expect(record).toMatchObject({
      status: "failed",
      validRows: 0,
      invalidRows: 1,
      error: { code: "no_valid_rows" },
    });
    expect(record.errorCount).toBeGreaterThan(1);
  });

  it("processes JSON uploads", async () => {
    const json = JSON.stringify({
      events: [{ flagKey: "a", timestamp: "2026-03-01", environment: "prod", enabled: true }],
    });
    const { record } = await uploadAndProcess(json, {
      fileName: "usage.json",
      contentType: "application/json",
    });
    expect(record).toMatchObject({ status: "completed", format: "json", validRows: 1 });
  });

  it("caps stored row errors but counts them all", async () => {
    const rows = Array.from({ length: 150 }, () => ",,bad key,2026-03-01,prod,,true,1,,").join(
      "\n",
    );
    const { record } = await uploadAndProcess(
      `${USAGE_COLUMNS.join(",")}\n,,ok,2026-03-01,prod,,true,1,,\n${rows}`,
    );
    expect(record.errorCount).toBe(150);
    expect(record.errors).toHaveLength(100);
    expect(record.status).toBe("completed");
  });

});

describe("the exact feature-flag template", () => {
  const TEMPLATE_HEADER = "organizationId,repositoryId,flagKey,timestamp,environment,userOrActorId,enabled,evaluationCount,source,metadata";

  it("imports a file with exactly the template's headers", async () => {
    expect(USAGE_COLUMNS.join(",")).toBe(TEMPLATE_HEADER);
    const text = `${TEMPLATE_HEADER}\r\n${ORG},acme/web,checkout.v2,2026-03-01T12:00:00Z,production,user-1,false,7,sdk,"{""region"":""eu""}"\r\n`;
    const { record } = await uploadAndProcess(text);
    expect(record).toMatchObject({ status: "completed", validRows: 1, invalidRows: 0 });
  });

  it("rejects misspelt or wrongly cased headers instead of silently ignoring them", async () => {
    const misspelt = await uploadAndProcess(TEMPLATE_HEADER.replace("evaluationCount", "evalutionCount") + "\n,acme/web,a,2026-03-01,production,,true,5,,\n");
    expect(misspelt.record).toMatchObject({ status: "failed", error: { code: "unknown_columns", message: expect.stringContaining('"evalutionCount" (did you mean "evaluationCount"?)') } });
    const cased = await uploadAndProcess(TEMPLATE_HEADER.replace("flagKey", "FlagKey") + "\n,acme/web,a,2026-03-01,production,,true,5,,\n");
    expect(cased.record.error).toMatchObject({ code: "unknown_columns", message: expect.stringContaining('"FlagKey" (did you mean "flagKey"?)') });
    const json = await uploadAndProcess(JSON.stringify([{ flagKey: "a", timestamp: "2026-03-01", environment: "production", enabled: true, evaluation_count: 3 }]), { fileName: "u.json", contentType: "application/json" });
    expect(json.record.error).toMatchObject({ code: "unknown_columns", message: expect.stringContaining('"evaluation_count"') });
    // Unrelated extra columns are still ignored.
    const extra = await uploadAndProcess(`${TEMPLATE_HEADER},region\n,acme/web,a,2026-03-01,production,,true,5,,,eu\n`);
    expect(extra.record).toMatchObject({ status: "completed", validRows: 1 });
  });

  it("reports each invalid row and field with its spreadsheet row number", async () => {
    const text = [
      TEMPLATE_HEADER,
      ",acme/web,ok.flag,2026-03-01,production,,true,1,,",
      ",acme/web,bad.enabled,2026-03-01,production,,maybe,1,,",
      ",acme/web,bad.count,2026-03-01,production,,true,-4,,",
      ",acme/web,future,2099-01-01,production,,true,1,,",
      ",unknown/repo,bad.repo,2026-03-01,production,,true,1,,",
      "other-org,acme/web,wrong.org,2026-03-01,production,,true,1,,",
    ].join("\n");
    const { record } = await uploadAndProcess(text);
    expect(record).toMatchObject({ status: "completed", validRows: 1, invalidRows: 5 });
    expect(record.errors.map((e) => [e.row, e.field])).toEqual([
      [3, "enabled"],
      [4, "evaluationCount"],
      [5, "timestamp"],
      [6, "repositoryId"],
      [7, "organizationId"],
    ]);
  });
});

describe("matching imported usage to a scan", () => {
  it("uses rows for this repository or no repository, never another repository's, and never guesses letter case", async () => {
    const { repositoryId: api } = await services.repositories.connect(actors.admin, ORG, { provider: "github", owner: "acme", name: "api" });
    const web = repositoryIdFor("github", "acme", "web");
    await uploadAndProcess(
      [
        USAGE_COLUMNS.join(","),
        ",acme/web,checkout.v2,2026-03-01T12:00:00Z,production,,false,10,sdk,",
        ",acme/api,checkout.v2,2026-03-01T12:00:00Z,production,,true,999,sdk,",
        ",,checkout.v2,2026-03-02T12:00:00Z,staging,,true,3,sdk,",
        ",acme/web,Search.Beta,2026-03-02T12:00:00Z,production,,true,5,sdk,",
      ].join("\n"),
    );
    const loader = firestoreUsageLoader(store, services.repos, () => NOW);
    const forWeb = await loader.load(ORG, ["checkout.v2", "search.beta"], web);
    expect(forWeb.byFlag.get("checkout.v2")!.map((a) => [a.environment, a.evaluations, a.enabledEvaluations]).sort()).toEqual([
      ["production", 10, 0],
      ["staging", 3, 3],
    ]);
    expect(forWeb.otherRepositoryRows).toBe(1);
    expect(forWeb.byFlag.has("search.beta")).toBe(false);
    expect(forWeb.caseMismatches).toEqual(["Search.Beta ≠ search.beta"]);

    const forApi = await loader.load(ORG, ["checkout.v2"], api);
    expect(forApi.byFlag.get("checkout.v2")!.map((a) => a.evaluations).sort((a, b) => a - b)).toEqual([3, 999]);
  });
});
