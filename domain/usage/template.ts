import { toCsv } from "@/domain/usage/csv";
import { USAGE_COLUMNS } from "@/domain/usage/usage-row";

/** Example rows for the downloadable CSV template (organizationId may be left blank). */
const EXAMPLE_ROWS = [
  ["", "acme/web", "checkout.new-flow", "2026-03-01T12:00:00Z", "production", "user-123", "true", "42", "launchdarkly", '{"region":"eu"}'],
  ["", "", "search.beta", "1772366400", "staging", "", "false", "1", "sdk", ""],
];

export const USAGE_TEMPLATE_FILE_NAME = "usage-import-template.csv";

export function usageTemplateCsv(): string {
  return toCsv(USAGE_COLUMNS, EXAMPLE_ROWS);
}
