import { describe, expect, it } from "vitest";
import { aggregateUsage } from "@/domain/usage/aggregate";
import { csvCell, parseCsv, toCsv } from "@/domain/usage/csv";
import {
  MAX_USAGE_ROWS,
  UsageFileError,
  assertUploadSize,
  decodeText,
  detectUploadFormat,
  parseUsageFile,
  sanitizeDisplayName,
} from "@/domain/usage/parse-file";
import { usageTemplateCsv } from "@/domain/usage/template";
import { USAGE_COLUMNS, parseTimestamp } from "@/domain/usage/usage-row";
import { validateUsageRecords, type ValidationContext } from "@/domain/usage/validate";

const NOW = new Date("2026-03-10T12:00:00Z");
const enc = (s: string) => new TextEncoder().encode(s);
const ctx: ValidationContext = {
  organizationId: "orgA",
  now: NOW,
  resolveRepository: (v) =>
    ({ "acme/web": "repo-web", "repo-web": "repo-web" })[v.toLowerCase()] ?? null,
};
const fileError = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(UsageFileError);
    return (e as UsageFileError).code;
  }
  throw new Error("expected a UsageFileError");
};

describe("CSV parsing", () => {
  it("handles quotes, escaped quotes, embedded commas/newlines and CRLF with correct row numbers", () => {
    const text = 'a,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,"multi\nline",z\n3,,\n';
    const { header, records, error } = parseCsv(text);
    expect(error).toBeNull();
    expect(header).toEqual(["a", "b", "c"]);
    expect(records).toEqual([
      { row: 2, cells: ["1", "x, y", 'say "hi"'] },
      { row: 4, cells: ["2", "multi\nline", "z"] },
      { row: 6, cells: ["3", "", ""] },
    ]);
  });

  it("reports unterminated quotes", () => {
    expect(parseCsv('a\n"oops\n').error).toEqual({ row: 2, message: "Unterminated quoted field." });
  });

  it("neutralises spreadsheet formulas when writing CSV", () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("plain")).toBe("plain");
    expect(toCsv(["a"], [["1,2"]])).toBe('a\r\n"1,2"\r\n');
  });
});

describe("file validation", () => {
  it("accepts only .csv/.json with matching browser types", () => {
    expect(detectUploadFormat("usage.CSV", "application/vnd.ms-excel")).toBe("csv");
    expect(detectUploadFormat("usage.json", "application/json")).toBe("json");
    expect(fileError(() => detectUploadFormat("usage.exe", "application/octet-stream"))).toBe(
      "unsupported_type",
    );
    expect(fileError(() => detectUploadFormat("usage.csv.exe", "text/csv"))).toBe(
      "unsupported_type",
    );
    expect(fileError(() => detectUploadFormat("usage.csv", "application/x-msdownload"))).toBe(
      "type_mismatch",
    );
  });

  it("enforces size limits", () => {
    expect(fileError(() => assertUploadSize(0))).toBe("empty");
    expect(fileError(() => assertUploadSize(10 * 1024 * 1024 + 1))).toBe("too_large");
    expect(() => assertUploadSize(1024)).not.toThrow();
  });

  it("strips paths and odd characters from display names", () => {
    expect(sanitizeDisplayName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeDisplayName("C:\\Users\\me\\usage<script>.csv")).toBe("usage_script_.csv");
    expect(sanitizeDisplayName("...")).toBe("upload");
    expect(sanitizeDisplayName("rapport été.csv")).toBe("rapport été.csv");
  });

  it("rejects binary, invalid UTF-8 and strips a BOM", () => {
    expect(fileError(() => decodeText(new Uint8Array([0x50, 0x4b, 0x00, 0x03])))).toBe("binary");
    expect(fileError(() => decodeText(new Uint8Array([0xff, 0xfe, 0x41])))).toBe("encoding");
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe("a");
  });

  it("requires a header with the required columns and no duplicates", () => {
    expect(fileError(() => parseUsageFile(enc("flagKey,timestamp\nx,2026-01-01\n"), "csv"))).toBe(
      "missing_columns",
    );
    expect(
      fileError(() =>
        parseUsageFile(enc("flagKey,flagKey,timestamp,environment,enabled\n"), "csv"),
      ),
    ).toBe("duplicate_column");
    expect(
      fileError(() => parseUsageFile(enc("flagKey,timestamp,environment,enabled\n"), "csv")),
    ).toBe("no_rows");
  });

  it("caps the number of rows", () => {
    const header = "flagKey,timestamp,environment,enabled\n";
    const big = header + "a,2026-01-01,prod,true\n".repeat(MAX_USAGE_ROWS + 1);
    expect(fileError(() => parseUsageFile(enc(big), "csv"))).toBe("too_many_rows");
  });

  it("accepts JSON arrays or {events: [...]}, and rejects other shapes", () => {
    const event = {
      flagKey: "a",
      timestamp: "2026-03-01T00:00:00Z",
      environment: "prod",
      enabled: true,
    };
    expect(parseUsageFile(enc(JSON.stringify([event])), "json")).toHaveLength(1);
    expect(parseUsageFile(enc(JSON.stringify({ events: [event, event] })), "json")).toHaveLength(2);
    expect(fileError(() => parseUsageFile(enc('{"rows": []}'), "json"))).toBe("json_shape");
    expect(fileError(() => parseUsageFile(enc("{oops"), "json"))).toBe("malformed_json");
  });

  it("ignores unknown CSV columns and keeps known ones", () => {
    const [record] = parseUsageFile(
      enc("flagKey,timestamp,environment,enabled,__proto__\na,2026-01-01,prod,1,evil\n"),
      "csv",
    );
    expect(record!.values).toEqual({
      flagKey: "a",
      timestamp: "2026-01-01",
      environment: "prod",
      enabled: "1",
    });
  });
});

describe("row validation", () => {
  const csv = (rows: string) =>
    validateUsageRecords(parseUsageFile(enc(`${USAGE_COLUMNS.join(",")}\n${rows}`), "csv"), ctx);

  it("accepts valid rows and normalises values", () => {
    const result = csv(
      [
        ',acme/web,checkout.v2,2026-03-01T12:00:00Z,production,user-1,TRUE,42,launchdarkly,"{""region"":""eu""}"',
        "orgA,,search.beta,1772366400,staging,,no,,sdk,",
      ].join("\n"),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toHaveLength(2);
    expect(result.valid[0]).toMatchObject({
      row: 2,
      repositoryId: "repo-web",
      flagKey: "checkout.v2",
      enabled: true,
      evaluationCount: 42,
      metadata: { region: "eu" },
    });
    expect(result.valid[1]).toMatchObject({
      row: 3,
      repositoryId: null,
      enabled: false,
      evaluationCount: 1,
      source: "sdk",
    });
    expect(result.valid[1]!.timestamp.toISOString()).toBe("2026-03-01T12:00:00.000Z");
  });

  it("reports every invalid field with its spreadsheet row number", () => {
    const result = csv(
      [
        ",,checkout.v2,2026-03-01,production,,true,1,,", // row 2 valid
        "orgB,,bad key,not-a-date,prod env,,maybe,0,,{oops", // row 3: many errors
        ",unknown/repo,a,2099-01-01T00:00:00Z,production,,true,1,,", // row 4: repo + future
        ",,a,2026-03-01,production,,true", // row 5: wrong column count
      ].join("\n"),
    );
    expect(result.totalRows).toBe(4);
    expect(result.valid.map((v) => v.row)).toEqual([2]);
    expect(result.invalidRows).toBe(3);
    const row3 = result.errors.filter((e) => e.row === 3).map((e) => e.field);
    expect(row3).toEqual(
      expect.arrayContaining([
        "organizationId",
        "flagKey",
        "timestamp",
        "environment",
        "enabled",
        "evaluationCount",
        "metadata",
      ]),
    );
    expect(result.errors).toEqual(
      expect.arrayContaining([
        { row: 3, field: "organizationId", message: "Belongs to a different organization." },
        { row: 4, field: "timestamp", message: "Timestamp is in the future." },
        { row: 5, field: null, message: "Wrong number of columns for this row." },
      ]),
    );
  });

  it("numbers JSON rows by position and rejects non-objects", () => {
    const records = parseUsageFile(
      enc(
        JSON.stringify([
          { flagKey: "a", timestamp: 1772366400000, environment: "prod", enabled: 1 },
          "nope",
          { flagKey: "b" },
        ]),
      ),
      "json",
    );
    const result = validateUsageRecords(records, ctx);
    expect(result.valid.map((v) => v.row)).toEqual([1]);
    expect(result.errors.find((e) => e.row === 2)?.message).toMatch(/JSON object/);
    expect(result.errors.filter((e) => e.row === 3).map((e) => e.field)).toEqual(
      expect.arrayContaining(["timestamp", "environment", "enabled"]),
    );
  });

  it("limits metadata size and shape", () => {
    const big = JSON.stringify({
      blob: "x".repeat(400),
      more: "y".repeat(400),
      evenMore: "z".repeat(400),
      last: "w".repeat(400),
      extra: "v".repeat(400),
      final: "u".repeat(400),
    });
    const result = validateUsageRecords(
      [
        {
          row: 1,
          values: {
            flagKey: "a",
            timestamp: "2026-03-01",
            environment: "p",
            enabled: true,
            metadata: big,
          },
        },
        {
          row: 2,
          values: {
            flagKey: "a",
            timestamp: "2026-03-01",
            environment: "p",
            enabled: true,
            metadata: { nested: { no: 1 } },
          },
        },
      ],
      ctx,
    );
    expect(result.errors.map((e) => [e.row, e.field])).toEqual([
      [1, "metadata"],
      [2, "metadata"],
    ]);
  });

  it("parses ISO dates and epoch seconds/milliseconds only", () => {
    expect(parseTimestamp("2026-03-01")?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(parseTimestamp(1772366400)?.getTime()).toBe(1772366400000);
    expect(parseTimestamp("1772366400000")?.getTime()).toBe(1772366400000);
    expect(parseTimestamp("March 1st")).toBeNull();
    expect(parseTimestamp("42")).toBeNull();
  });
});

describe("aggregation", () => {
  it("sums evaluations per flag/environment/repository and counts unique actors without keeping them", () => {
    const { valid } = validateUsageRecords(
      [
        {
          row: 1,
          values: {
            flagKey: "a",
            timestamp: "2026-03-01",
            environment: "prod",
            enabled: true,
            evaluationCount: "5",
            userOrActorId: "u1",
          },
        },
        {
          row: 2,
          values: {
            flagKey: "a",
            timestamp: "2026-03-05",
            environment: "prod",
            enabled: false,
            evaluationCount: "2",
            userOrActorId: "u2",
          },
        },
        {
          row: 3,
          values: {
            flagKey: "a",
            timestamp: "2026-02-20",
            environment: "prod",
            enabled: true,
            userOrActorId: "u1",
          },
        },
        {
          row: 4,
          values: { flagKey: "a", timestamp: "2026-03-01", environment: "staging", enabled: true },
        },
      ],
      ctx,
    );
    const aggregates = aggregateUsage(valid);
    expect(aggregates).toHaveLength(2);
    const prod = aggregates.find((a) => a.environment === "prod")!;
    expect(prod).toMatchObject({
      evaluations: 8,
      enabledEvaluations: 6,
      disabledEvaluations: 2,
      uniqueActors: 2,
    });
    expect(prod.firstSeenAt.toISOString().slice(0, 10)).toBe("2026-02-20");
    expect(prod.lastSeenAt.toISOString().slice(0, 10)).toBe("2026-03-05");
    expect(JSON.stringify(aggregates)).not.toContain("u1");
  });
});

describe("usage template", () => {
  it("ships a template with every column whose example rows validate", () => {
    const template = usageTemplateCsv();
    expect(template.split("\r\n")[0]).toBe(USAGE_COLUMNS.join(","));
    const result = validateUsageRecords(parseUsageFile(enc(template), "csv"), ctx);
    expect(result.errors).toEqual([]);
    expect(result.valid).toHaveLength(2);
  });
});
