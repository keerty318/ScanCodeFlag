import { MAX_USAGE_IMPORT_BYTES } from "@/domain/models/usage-import";
import { parseCsv } from "@/domain/usage/csv";
import { REQUIRED_USAGE_COLUMNS, USAGE_COLUMNS, type UsageColumn } from "@/domain/usage/usage-row";

/**
 * File-level validation and parsing into raw records with row numbers.
 * Anything wrong with the file as a whole (encoding, structure, columns, size)
 * is a FileError; problems with individual records are left to row validation.
 */

export const MAX_USAGE_ROWS = 100_000;

export type UploadFormat = "csv" | "json";

/** Untyped input until validated. `__cellCount` / `__notObject` flag structural row problems. */
export interface RawRecord {
  row: number;
  values: Record<string, unknown>;
}

export class UsageFileError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UsageFileError";
  }
}

/** Allowed extensions → normalized content type stored with the upload. */
export const UPLOAD_CONTENT_TYPES: Record<UploadFormat, string> = {
  csv: "text/csv",
  json: "application/json",
};

/** Content types browsers report for each format (Windows reports CSV as Excel). */
const ACCEPTED_BROWSER_TYPES: Record<UploadFormat, string[]> = {
  csv: ["text/csv", "application/vnd.ms-excel", "text/plain", "application/csv", ""],
  json: ["application/json", "text/json", "text/plain", ""],
};

/** Determines the format from the file name and checks the browser-reported type agrees. */
export function detectUploadFormat(fileName: string, browserType: string): UploadFormat {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext !== "csv" && ext !== "json") {
    throw new UsageFileError("unsupported_type", "Only .csv and .json files are supported.");
  }
  if (!ACCEPTED_BROWSER_TYPES[ext].includes(browserType.toLowerCase())) {
    throw new UsageFileError("type_mismatch", `The file's type (${browserType}) doesn't match a .${ext} file.`);
  }
  return ext;
}

export function assertUploadSize(sizeBytes: number): void {
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) throw new UsageFileError("empty", "The file is empty.");
  if (sizeBytes > MAX_USAGE_IMPORT_BYTES) {
    throw new UsageFileError("too_large", `Files must be ${MAX_USAGE_IMPORT_BYTES / 1024 / 1024} MB or smaller.`);
  }
}

/** Display-only file name: base name, no control characters or unusual symbols. */
export function sanitizeDisplayName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^\p{L}\p{N}._\- ()]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned || "upload";
}

/** Strict UTF-8 decode; rejects binary content. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new UsageFileError("empty", "The file is empty.");
  if (bytes.subarray(0, 8192).includes(0)) throw new UsageFileError("binary", "The file looks binary, not text.");
  try {
    // ignoreBOM: false strips a leading UTF-8 BOM.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UsageFileError("encoding", "The file isn't valid UTF-8 text.");
  }
}

const squash = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, "");

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row[j]!;
      row[j] = next;
    }
  }
  return row[b.length]!;
}

/** The template column a header was probably meant to be (case, separators or a small typo), or null. */
export function intendedUsageColumn(name: string): UsageColumn | null {
  const n = squash(name);
  if (!n) return null;
  return USAGE_COLUMNS.find((c) => squash(c) === n) ?? USAGE_COLUMNS.find((c) => n.length >= 5 && editDistance(squash(c), n) <= 2) ?? null;
}

/**
 * Unknown columns are ignored, except near-misses of template columns: a
 * misspelt "evaluationCount" would otherwise silently count every row once.
 */
function checkUnknownColumns(names: Iterable<string>) {
  const misspelt: string[] = [];
  for (const name of names) {
    if ((USAGE_COLUMNS as readonly string[]).includes(name)) continue;
    const intended = intendedUsageColumn(name);
    if (intended) misspelt.push(`"${name}" (did you mean "${intended}"?)`);
  }
  if (misspelt.length) {
    throw new UsageFileError(
      "unknown_columns",
      `Unrecognised column(s): ${misspelt.slice(0, 5).join(", ")}. Column names are case-sensitive; expected: ${USAGE_COLUMNS.join(",")}.`,
    );
  }
}

function checkRowCount(count: number) {
  if (count === 0) throw new UsageFileError("no_rows", "The file has no data rows.");
  if (count > MAX_USAGE_ROWS) {
    throw new UsageFileError("too_many_rows", `Files can contain at most ${MAX_USAGE_ROWS.toLocaleString("en")} rows.`);
  }
}

function parseCsvRecords(text: string): RawRecord[] {
  const { header, records, error } = parseCsv(text, MAX_USAGE_ROWS);
  if (error?.message.startsWith("More than")) checkRowCount(MAX_USAGE_ROWS + 1);
  if (error) throw new UsageFileError("malformed_csv", `Row ${error.row}: ${error.message}`);
  if (!header.length) throw new UsageFileError("no_header", "The file has no header row.");

  const seen = new Set<string>();
  for (const name of header) {
    if (seen.has(name)) throw new UsageFileError("duplicate_column", `Column "${name}" appears more than once.`);
    seen.add(name);
  }
  checkUnknownColumns(header);
  const missing = REQUIRED_USAGE_COLUMNS.filter((c) => !seen.has(c));
  if (missing.length) {
    throw new UsageFileError("missing_columns", `Missing required columns: ${missing.join(", ")}. Download the template for the expected format.`);
  }
  checkRowCount(records.length);

  const known = header.map((h) => ((USAGE_COLUMNS as readonly string[]).includes(h) ? (h as UsageColumn) : null));
  return records.map((record) => {
    const values: RawRecord["values"] = {};
    known.forEach((column, i) => {
      if (column) values[column] = record.cells[i] ?? "";
    });
    if (record.cells.length !== header.length) {
      values.__cellCount = record.cells.length;
    }
    return { row: record.row, values };
  });
}

function parseJsonRecords(text: string): RawRecord[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new UsageFileError("malformed_json", `The file isn't valid JSON (${(error as Error).message.slice(0, 120)}).`);
  }
  const items = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { events?: unknown }).events)
      ? (data as { events: unknown[] }).events
      : null;
  if (!items) throw new UsageFileError("json_shape", 'JSON must be an array of events or an object like {"events": [...]}.');
  checkRowCount(items.length);
  checkUnknownColumns(new Set(items.slice(0, 1000).flatMap((item) => (item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : []))));
  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { row: index + 1, values: { __notObject: true } };
    }
    const values: RawRecord["values"] = {};
    for (const column of USAGE_COLUMNS) {
      if (column in item) values[column] = (item as Record<string, unknown>)[column];
    }
    return { row: index + 1, values };
  });
}

export function parseUsageFile(bytes: Uint8Array, format: UploadFormat): RawRecord[] {
  assertUploadSize(bytes.length);
  const text = decodeText(bytes);
  return format === "csv" ? parseCsvRecords(text) : parseJsonRecords(text);
}
