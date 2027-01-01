import type { RowError } from "@/domain/models/usage-import";
import type { RawRecord } from "@/domain/usage/parse-file";
import { usageRowSchema, type UsageRow } from "@/domain/usage/usage-row";

export interface ValidatedRow extends Omit<UsageRow, "repositoryId"> {
  row: number;
  /** Resolved organization repository id, or null when not provided. */
  repositoryId: string | null;
}

export interface ValidationResult {
  valid: ValidatedRow[];
  errors: RowError[];
  totalRows: number;
  invalidRows: number;
}

export interface ValidationContext {
  organizationId: string;
  now: Date;
  /** Maps a repository id or `owner/name` to the org's repository id; null if unknown. */
  resolveRepository: (value: string) => string | null;
}

/**
 * Validates every record and collects row-level errors with row numbers.
 * One record can produce several errors (one per invalid field).
 */
export function validateUsageRecords(records: RawRecord[], context: ValidationContext): ValidationResult {
  const schema = usageRowSchema(context);
  const valid: ValidatedRow[] = [];
  const errors: RowError[] = [];
  let invalidRows = 0;

  for (const record of records) {
    const values = record.values;
    if (values.__notObject) {
      invalidRows++;
      errors.push({ row: record.row, field: null, message: "Each event must be a JSON object." });
      continue;
    }
    const rowErrors: RowError[] = [];
    if (typeof values.__cellCount === "number") {
      rowErrors.push({ row: record.row, field: null, message: "Wrong number of columns for this row." });
    }
    const parsed = schema.safeParse(values);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path[0] !== undefined ? String(issue.path[0]) : null;
        rowErrors.push({ row: record.row, field, message: issue.message.slice(0, 300) });
      }
    }
    let repositoryId: string | null = null;
    if (parsed.success && parsed.data.repositoryId) {
      repositoryId = context.resolveRepository(parsed.data.repositoryId);
      if (!repositoryId) {
        rowErrors.push({ row: record.row, field: "repositoryId", message: "Not a repository connected to this organization." });
      }
    }
    if (rowErrors.length || !parsed.success) {
      invalidRows++;
      errors.push(...rowErrors);
      continue;
    }
    valid.push({ ...parsed.data, repositoryId, row: record.row });
  }
  return { valid, errors, totalRows: records.length, invalidRows };
}
