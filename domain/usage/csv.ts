/**
 * RFC 4180 CSV parsing and safe CSV writing. No dependencies.
 *   - quoted fields, escaped quotes (""), embedded commas and newlines
 *   - CRLF / LF line endings, optional UTF-8 BOM (stripped by the decoder)
 *   - reports the spreadsheet row number of every record (header = row 1)
 */

export interface CsvRecord {
  /** Spreadsheet-style row number of the record's first line (header is row 1). */
  row: number;
  cells: string[];
}

export interface CsvParseResult {
  header: string[];
  records: CsvRecord[];
  error: { row: number; message: string } | null;
}

export function parseCsv(text: string, maxRecords = Number.POSITIVE_INFINITY): CsvParseResult {
  const records: CsvRecord[] = [];
  let header: string[] | null = null;
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordStart = 1;
  let fieldStarted = false;

  const pushRecord = () => {
    cells.push(field);
    const blank = cells.length === 1 && cells[0] === "";
    if (!blank) {
      if (!header) header = cells.map((c) => c.trim());
      else records.push({ row: recordStart, cells });
    }
    cells = [];
    field = "";
    fieldStarted = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ",") {
      cells.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      pushRecord();
      line++;
      recordStart = line;
      if (records.length > maxRecords) {
        return { header: header ?? [], records, error: { row: recordStart, message: `More than ${maxRecords} rows.` } };
      }
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) return { header: header ?? [], records, error: { row: recordStart, message: "Unterminated quoted field." } };
  if (field !== "" || cells.length > 0) pushRecord();
  if (records.length > maxRecords) {
    return { header: header ?? [], records, error: { row: recordStart, message: `More than ${maxRecords} rows.` } };
  }
  return { header: header ?? [], records, error: null };
}

/**
 * Escapes a value for CSV output. Cells starting with =, +, -, @, tab or CR are
 * prefixed with an apostrophe so spreadsheets don't execute them as formulas
 * (CSV injection).
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
