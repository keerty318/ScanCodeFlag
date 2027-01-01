# Usage-log imports

Usage logs tell the analysis which flags are still evaluated, where, and whether they're
always on or always off. Import them at **/imports** (Maintainer or Admin).

## Supported inputs

| Input | How |
| --- | --- |
| CSV | Upload a `.csv` file. [Download the template](/api/imports/template). |
| JSON | Upload a `.json` file containing an array of events, or `{ "events": [...] }`. |
| Legacy demo dataset | Imports with format `demo` were created by the removed demo mode. They are kept but never listed or used by scans. |
| API (future) | Implement `UsageApiAdapter` in `domain/usage/sources.ts`; records flow through the same validation. |

Limits: **10 MB**, **100,000 rows**, **20,000** distinct flag/environment/repository combinations per file.

## Columns

| Column | Required | Format |
| --- | --- | --- |
| `organizationId` | no | If present, must equal the current organization (rows for other orgs are rejected). |
| `repositoryId` | no | A connected repository's id **or** `owner/name`. Unknown repositories are row errors. |
| `flagKey` | **yes** | Letters, digits, `. _ : / -`, up to 200 characters. |
| `timestamp` | **yes** | ISO 8601 (`2026-03-01T12:00:00Z`, `2026-03-01`) or epoch seconds/milliseconds. Not before 2000, not in the future. |
| `environment` | **yes** | Letters, digits, `. _ -`, up to 64 characters. |
| `userOrActorId` | no | Up to 200 characters. Used only to count unique actors; never stored. |
| `enabled` | **yes** | `true/false`, `1/0`, `yes/no`, `on/off`. |
| `evaluationCount` | no (default 1) | Whole number, 1 to 1,000,000,000. |
| `source` | no (default `import`) | e.g. `launchdarkly`, `sdk`. Letters, digits, `. _ : -`. |
| `metadata` | no | JSON object of simple values (CSV: a JSON string), at most 30 keys and 2 KB. |

The template's header row is exactly:

```
organizationId,repositoryId,flagKey,timestamp,environment,userOrActorId,enabled,evaluationCount,source,metadata
```

Column names are case-sensitive. These fail the file:
- duplicate columns;
- missing required columns;
- a column that is a **near-miss of a template column**: a different case (`FlagKey`), `_` or `-` instead of camelCase (`evaluation_count`), or a typo of one or two letters (`evalutionCount`). The error names the column it was probably meant to be. Without this check a misspelt `evaluationCount` would silently count every row once.

Other unrelated extra columns are ignored. JSON keys are checked the same way.

## Lifecycle

```
Pending ──► Processing ──► Completed   (at least one valid row)
                     └──► Failed       (file-level error, or no valid rows)
```

1. The browser checks the extension, type and size (≤ 10 MB) for fast feedback, then sends the
   file in one request to the `importUsageFileAction` Server Action. Nothing goes to Cloud
   Storage, so this works on the Firebase Spark plan. The request is authenticated,
   rate-limited and capped at 11 MB (`next.config.ts`).
2. The server re-checks the size before reading, validates the name and type again, and creates
   the import (**Pending**, maintainers only).
3. It claims the import (Pending → Processing, atomically) and, in memory:
   - decodes strict UTF-8 and rejects binary;
   - parses the file and validates every row (Zod);
   - writes per-(flag, environment, repository) aggregates;
   - updates each flag's `lastUsageDate`, environments and repositories;
   - records counts and errors;
   - deletes the uploaded file.

## Errors

- **Row errors** list the row, the field and the message. CSV rows are numbered like a spreadsheet
  (header = row 1, first data row = row 2). JSON rows use their 1-based position in the array.
  A row with several bad fields produces one error per field.
- The first 100 row errors are stored on the import. The total is always counted.
  "Download errors" exports them as CSV.
- **File errors** fail the import, with one message. Causes include: unsupported type, empty,
  too large, binary, not UTF-8, malformed CSV/JSON, missing, duplicate or misspelt columns
  (`unknown_columns`), too many rows, or an upload that doesn't match its declaration.

## How usage is matched to a scan

Runtime evidence is attached to a scanned flag only where the match is reliable:

- **Same flag key, exactly.** Keys are case-sensitive. An imported key that differs from a scanned key only in letter case is **not** matched, and the scan says so in a `USAGE_KEY_CASE_MISMATCH` warning.
- **Same repository, or none.** A row whose `repositoryId` names another connected repository never counts for this one. A row without `repositoryId` counts for every repository that uses the key, because flag keys are organization-wide in flag services.
- **Observation window:** from the earliest matched row to the scan (at most 365 days). With no matched rows, the scan reports `NO_USAGE_DATA`, and missing usage is never evidence of non-use.

**`enabled=false` is never proof that a flag or its code is unused.** Disabled evaluations still mean the flag is evaluated. In the scan report they make `isUsed` `true`, and an always-off flag's evidence says "always disabled at runtime … not evidence that it or its code is unused". Analysis classifies a flag as Unused only from code references, never from `enabled`.

## Security and privacy

- **Path traversal is impossible.** The user's file name is a sanitized display label only, and
  it's never used as a path: the file isn't written anywhere.
- **Uploads are validated twice:** by type and extension in the browser (for fast feedback), and
  on the server (size, name, type, encoding, every row). The raw bytes live only for the request.
- **Spreadsheet formula injection:** exported CSVs (template, errors) prefix cells that start with
  `= + - @` so spreadsheets don't execute them.
- **Raw rows aren't kept.** They may contain user identifiers, so only aggregates are stored
  (`usageImports/{id}/aggregates`), unique actors are counted in memory, and the uploaded file is
  deleted after processing.
- `usageImports` and aggregates are server-written. Members can read them, and other
  organizations can't.

## Data written

| Path | Content |
| --- | --- |
| `organizations/{org}/usageImports/{importId}` | format, display name, status, totalRows, validRows, invalidRows, errorCount, errors (≤ 100), file error, flagCount, aggregateCount, uploadedBy, timestamps |
| `organizations/{org}/usageImports/{importId}/aggregates/{id}` | flagKey, environment, repositoryId, evaluations, enabled/disabled evaluations, uniqueActors, first/last seen |
| `organizations/{org}/flags/{flagId}` | `lastUsageDate`, `environments`, `repositoryIds` merged (new flags are created with source `import`) |
