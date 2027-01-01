# Unused-code cleanup

ScanCodeFlag analyses the code in a scanned repository for code that looks unused, proposes precise deletions, and opens a pull request only after a person explicitly accepts. **The repository is never changed before acceptance**, the base branch is never pushed to directly, and nothing counts as removed until GitHub confirms the merge.

```
Connect repository → Scan (every file accounted for) → CSV report → Review findings → Preview deletion → Accept or reject → Pull request → Merge on GitHub
```

## Repository coverage

Every scan pins one commit, lists **every file** on the branch at that commit (paginated; when GitHub truncates the recursive tree, directories are walked one level at a time, skipping dependency folders) and records what happened to each file:

| Outcome              | Reasons                                                                                                                                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skipped (never read) | `possible_secret` (`.env*` except examples, keys, certificates, credential files), `binary_or_media`, `vendored_or_generated` (`node_modules`, `dist`, `build`, virtualenvs, lockfiles, minified files, source maps…), `excluded_by_settings`, `unsupported_language`, `too_large` |
| Failed               | `unreadable`, `too_large`, `binary_content`, `parse_error`                                                                                                                                                                                                                         |
| Analyzed             | read and analysed; counted per language                                                                                                                                                                                                                                            |

`scan.coverage` holds the totals (`discovered = skipped + eligible`, `eligible = analyzed + failed`), counts per reason and per language, and whether the listing was truncated. The per-file entries are in `scans/{scanId}/fileCoverage`. A scan with failed files or a truncated listing is **`partially_completed`** with a `PARTIAL_COVERAGE` warning — never reported as complete. The scan page shows the counts and the list of skipped and failed files with their reasons.

The scan page shows six buckets, derived from the stored counts by `coverageBuckets` (`domain/scans/coverage.ts`):

| Bucket             | Meaning                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| Discovered         | every file in the listing                                                                                       |
| Fully analyzed     | unused-code analysis of the contents (JavaScript, TypeScript, Python, HTML)                                     |
| Partially analyzed | read only for file references (CSS), references to code (JSON, YAML, configuration) or feature flags (Go, Java) |
| Unsupported        | no analyzer for the language (`skipped:unsupported_language`)                                                   |
| Skipped            | not read for another reason (secrets, binary, generated, settings, size)                                        |
| Failed             | eligible but unreadable or unparsable                                                                           |

Scans recorded before analysis depths existed show a single "Analyzed" count: the split isn't guessed.

`package.json`, `tsconfig*.json` and `jsconfig.json` are read for the code analysis (entry points and path aliases) even though the flag scanner ignores them.

## Analyzers

Each language has an analyzer (`domain/code-analysis/analyzers.ts`: `LanguageAnalyzer` = per-file summary + naming conventions + whether automatic cleanup is supported). No repository code is ever executed.

| Language                        | Parser                                                                                                                              | Automatic cleanup                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| JavaScript, TypeScript, JSX/TSX | TypeScript compiler                                                                                                                 | yes, with strong evidence         |
| Python                          | structural lexer (`domain/code-analysis/python.ts`)                                                                                 | **no** — findings are review-only |
| HTML                            | inline `<script>` blocks are scanned for feature flags; `<script src>` paths count as references                                    | —                                 |
| Others (Go, Java, Ruby, CSS, …) | not analysed for unused code (Go/Java flags are still detected); listed under coverage as `unsupported_language`, never as analysed | —                                 |

| Kind                               | Rule                                 | Evidence used                                                                                                                                                                          | Deletion proposed when                                                                                                                       |
| ---------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Unused import                      | `<lang>.unused-import`               | the imported name isn't used in the file (property names like `console.log` don't count; Python: string annotations and `__all__` count as uses; `__init__.py` imports are re-exports) | JS/TS: always (the risk that a removed module's side effects stop is listed)                                                                 |
| Unused function, class or constant | `<lang>.unused-module-declaration`   | a module-level declaration that isn't exported (Python: `_private` names) and isn't referenced in its file; decorated Python definitions are never reported                            | its initializer has no side effects and its name doesn't appear as a string anywhere                                                         |
| Export nobody imports              | `<lang>.export-not-imported`         | no file imports that name; a name imported only by an import that is itself unused is reported with `IMPORTED_BUT_UNUSED` and stays review-only until that import is removed           | the declaration is removable, isn't used in its own file, the file isn't an entry point or convention file, and nothing weakens the evidence |
| Unused file                        | `<lang>.file-not-imported`           | no file imports, requires, re-exports or dynamically imports it, and no HTML/config names its exact path                                                                               | it isn't an entry point or convention file, its name isn't mentioned in configuration, HTML or strings, and nothing weakens the evidence     |
| Unreachable code                   | `<lang>.unreachable-after-exit`      | statements after `return`/`throw`/`raise`/`break`/`continue`; `if (false) { … }`                                                                                                       | no hoisted declarations are involved                                                                                                         |
| Duplicate definition               | `javascript.duplicate-function-body` | two functions with an identical body (≥ 80 characters)                                                                                                                                 | never: review only                                                                                                                           |

**Evidence grades.** Every finding is graded _strong_, _moderate_ or _weak_, with a confidence. Only strong evidence in a language with automatic cleanup gets a proposed deletion (`actionable`); everything else is **review only**.

**What weakens evidence repository-wide** (and turns file and export findings into review-only):

- code loaded by computed name (`import(variable)`, `require(variable)`, `eval`, `new Function`, `importlib`, `__import__`, `exec`)
- imports that can't be resolved (tsconfig `paths` are resolved; unknown `@/…`, `~/…`, `#…` aren't; local-looking Python modules that don't exist)
- template/component files that can import code but aren't analysed (`.vue`, `.svelte`, `.astro`, `.mdx`, …)
- source files that weren't read (excluded, too large, unreadable)
- an incomplete file list from GitHub
- `package.json` publishing the repository as a package

**What weakens a single file or export:**

- **Decorators** (TypeScript classes or members, Python definitions): frameworks register decorated code by reflection or dependency injection (`@Entity`, `@Injectable`, `@Controller`, `@app.route`, `@pytest.fixture`). A file declaring decorated code, and a decorated export, are never strong.
- **Configuration globs** that single out files, such as a TypeORM `"entities": ["dist/**/*.entity.js"]` or `"subscribers": ["src/subscribers/*.ts"]`. Matching files and their exports are review-only, with the configuration file as related evidence. Globs are matched from the repository root and from the referencing file's folder, and compiled-output globs (`dist/**/*.entity.js`) also match the TypeScript sources by file name. Whole-tree tooling globs (`src/**/*`, Tailwind `content`, `**/*.ts`) and anything in `tsconfig`/`jsconfig` only scope a tool, so they don't count (`isSpecificGlob`).

**Conventions** never reported as unused files: JS/TS — Next.js `app/**/page|layout|route…` and `pages/**`, `routes/**`, `api/**`, `middleware`/`proxy`, `*.config.*`, `index`/`main`/`server`/`cli`, `scripts/`, `bin/`, `public/`, `functions/`, tests, stories, fixtures, mocks. Python — `__init__.py`, `__main__.py`, files with a `__main__` guard, `conftest`/`setup`/`manage`/`wsgi`/`asgi`/`app`/`main`, Django module names (`models`, `views`, `urls`, `admin`, `apps`, …), `migrations/`, `tests/`, `scripts/`, `test_*.py`, `*_test.py`, and modules named in settings strings (`INSTALLED_APPS`, `"pkg.mod:func"`).

**Not analysed:** unused function parameters and nested (non-module-level) declarations; plain browser scripts' globals (they may be called from HTML); inline HTML script code (checked for flags and for the files it loads only).

## Usage status

Every finding and report row carries a `usageStatus` (`domain/code-analysis/status.ts`):

| Status                    | Meaning                                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `referenced`              | used (report rows for retained items)                                                                                                                                               |
| `confirmed_unused`        | only for names scoped to one module (imports, private declarations) with strong evidence: every use would have to be in that file, and none is. Still not proof the code never runs |
| `potentially_unused`      | no reference found, but code outside the file could use it                                                                                                                          |
| `potentially_unreachable` | code after an exit statement or in a constant-false branch                                                                                                                          |
| `unable_to_determine`     | the evidence is weak (dynamic loading, names in strings, unresolved imports) or the finding is a duplicate                                                                          |

`isReferenced` is `true`, `false` or `unknown` accordingly.

**`isUsed` and `referenceCount`.** Stored on every finding and on referenced (retained) items:

|                                    | `isUsed`                                                                                                     | `referenceCount`                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Referenced item                    | `true` (an import, a reference in its own file, a literal `import()`, or a framework/entry-point convention) | importing files or same-file references; `null` when used only by convention |
| Finding, strong evidence           | `false` (no recognized use and no known doubt)                                                               | `0` (`null` for unreachable code)                                            |
| Finding, moderate or weak evidence | `null`: no recognized use, but one can't be ruled out                                                        | `0` (`null` for duplicates)                                                  |

`isUsed=false` is never inferred from missing runtime events or usage logs, only from static evidence. Mentions that don't count as uses (an unused import of it, a string with its name, a configuration glob) are listed under the finding's related evidence.

## Proposal preview (nothing changes on GitHub)

`CodeCleanupService.propose` (Server Action `proposeCleanupAction`, maintainers):

1. checks the findings are open, actionable, from one repository/branch/scan, and that the scan recorded a commit;
2. re-runs the repository-wide analysis over the scan's stored per-file summaries: each finding must still be strongly unused;
3. reads only the affected files **at the scanned commit** (read-only GitHub calls);
4. re-locates every target in the file and re-verifies it, then deletes only its lines (plus a directly attached doc comment). If anything doesn't match, the whole file is refused;
5. checks the cleaned files parse; reports names that would become unused (never removes them);
6. stores the proposal in Firestore (`patches/{id}`, `kind: "code"`: diff, exact deletions, checks, base commit, per-file hashes, and the change set's SHA-256 fingerprint). The cleaned contents aren't stored: accepting rebuilds them from the scanned commit and must reproduce the fingerprint exactly, so no Cloud Storage is needed;
7. shows the AI summary of each item when AI is enabled (text only; it can't change the finding or recommend deleting review-only items).

Checks that are **not** run are reported as such: tests, linters and builds (ScanCodeFlag never runs repository code) and type checking (needs the project's dependencies). The repository's own CI runs on the pull request, and its results are shown after the PR opens.

## Accept

`CodeCleanupService.accept` (`acceptCleanupAction`, maintainers, after confirming "I reviewed every deletion"):

1. re-checks the caller's membership and role, the findings (still open, same scan), the repository and the stored contents' integrity;
2. checks that the base branch **still points at the analysed commit**. If not, the proposal becomes **stale** and must be regenerated after a rescan; nothing is created;
3. records the decision (proposal `approved`, findings `accepted`), then `PullRequestService`:
   - re-checks the branch head right before branching (stale again if it moved),
   - creates `ffm/cleanup-unused-code-<id>` **from that exact commit**,
   - commits only the accepted deletions (deleted files are removed in the same commit),
   - opens the pull request with the deletions, evidence, risks, checks and rollback guidance.

Before the branch is created, the App installation must be active with Contents and Pull requests: write (`INSUFFICIENT_PERMISSIONS` otherwise, nothing created). The branch is `scancodeflag/cleanup-<scanId>-<proposal>`. After the commit, ScanCodeFlag reads the committed diff back from GitHub (compare API): it must touch exactly the approved files (`COMMIT_MISMATCH` otherwise, no PR opened), and its real per-file line counts are stored (`committedFiles`, `linesAdded`, `linesDeleted`) and added to the PR description ("Committed changes"), together with the scan id and a link to the scan report. A retry reuses an existing open PR for the branch instead of opening a second one.

The branch, commit, PR number/URL, status and audit history are stored on `pullRequests/{pr-<patchId>}` (`kind: "code"`). A failed step is recorded with its reason (no success is shown) and can be retried.

## Merge into main

The pull request page (`/pull-requests/{id}`) reads the pull request from GitHub when it opens and shows the title and number, source and target branches, the analysed, cleanup and current target commits, the changed files with GitHub's diff and line counts, the CI checks GitHub reports, mergeability and every blocker, with a warning that merging updates the target branch in the real repository.

**Merge into main** (maintainers and admins) requires ticking "I understand…", typing the target branch name, choosing an allowed merge method and, when no CI checks ran, acknowledging that. The server then re-reads everything from GitHub and merges only if all conditions in [pull-requests.md](pull-requests.md#accepting-merge-and-declining) hold, pinned to the reviewed commit. It shows success only after GitHub reports the pull request merged; the page then shows "Merged into main", the merge commit (linked on GitHub), files and lines changed, and the scan report's removal statuses become `removed_merged`. GitHub's refusals (branch protection, conflicts, failing checks) are shown with GitHub's reason and the PR stays open.

**Checks.** ScanCodeFlag never runs the project's tests, linters, type checks or builds: it doesn't execute repository code. Its own checks are the syntax re-parse of every changed file before the proposal. Test, lint, type-check and build results come from the repository's CI on GitHub (check runs and commit statuses), are shown as reported, and gate the merge through the merge policy. A repository without CI shows "No CI checks ran".

Merges can still be done on GitHub by a person; ScanCodeFlag records them when GitHub reports them (webhook, background sync or "Refresh from GitHub").

## Reject

`CodeCleanupService.reject` (`rejectCleanupAction`, maintainers):

- marks the proposal and its findings rejected, with the optional reason;
- discards the unapproved change (stored contents deleted, diff cleared);
- makes **no GitHub calls**, so nothing in the repository changes and nothing needs to be restored;
- if an earlier acceptance already opened a pull request that isn't merged, it is **closed without merging**; branches are left as they are;
- a merged cleanup can't be rejected (a merge is never silently reverted).

### Rejecting one change of a proposal

`CodeCleanupService.leaveOut` ("Leave out…" on each item of a proposal with several changes; maintainers, before acceptance):
- rejects that one finding with the optional reason, so its code stays;
- regenerates the proposal for the remaining findings from the scanned commit, re-checking every target. The old proposal is superseded, and the new diff must be reviewed and accepted again;
- makes **no GitHub calls** (`cleanup.item_rejected` audit entry);
- refuses single-change proposals (reject the proposal instead), and accepted or stale proposals.

Rejections survive rescans; "Reopen" lets a later proposal include the finding again.

## Statuses

Proposed · Needs review · Blocked · Approved (creating the cleanup branch) · Committed to cleanup branch · Pull request opened · Ready to merge · Merge blocked · Merged · Rejected · Stale (the repository changed) · Failed · Pull request closed. They come from the stored proposal and what GitHub reported (`domain/cleanup/status.ts`); a deletion is never shown as done before GitHub confirms the merge.

## CSV report

Generated automatically when a scan finishes, from what the scan persisted (`domain/reports/build.ts`, `domain/reports/scan-report.ts`), and **generated on download** (`/api/scans/{scanId}/report`, members of the organization only). Nothing is stored by default. With `REPORT_STORAGE=firebase`, generated reports are also cached in Storage at `organizations/{org}/reports/scan-{scanId}.csv` (server-only writes, members read).

**Metadata on `scan.report`:** path, SHA-256, bytes, row count, format version, the scan status the file states (`scanStatus`), and `generatedAt`.

**Download:** `GET /api/scans/{scanId}/report`, the button on the scan page. It serves the stored file byte-for-byte after checking its hash. The file is regenerated (and stored again) when:
- the format version or the scan status changed;
- a code finding or a flag's finding was updated since;
- the file is missing or doesn't match its hash.

| Response | When |
| --- | --- |
| 401 | not signed in |
| 403 | no organization |
| 404 | bad id, or a scan outside the caller's active organization |
| 409 | the scan hasn't finished |

Only members of the scan's organization can download (`scans.read`). Each download is audited (`report.downloaded`).

**Format:** `scan-report-v4`, UTF-8 with a BOM (for Excel), CRLF line endings, RFC 4180 quoting. Commas, quotes, line breaks and any Unicode text are preserved. A cell starting with `= + - @`, a tab or a CR gets a leading `'` so spreadsheets don't run it as a formula.

```
scanId,repositoryName,branch,filePath,lineNumber,symbolName,symbolType,isUsed,usageStatus,referenceCount,referencedBy,confidence,deletionRisk,evidence,aiSummary,recommendedAction,reviewStatus,removalStatus
```

Rows, in order:

1. **One scan status row**, always present, so an empty or partially completed scan still says what happened:
   - `symbolType` is `scan` and `symbolName` is the final status (`completed` / `partially_completed`).
   - `evidence` has the completion time, commit, coverage (marked incomplete when it was), counts, analysis limitations, warnings and errors.
   - `aiSummary` has the repository-level AI summary, or why there is none.
   - The status is the one the scan finishes with: the report is written in the last stage using the worker's rule (any degraded stage means `partially_completed`).
2. **Every analysed feature flag** (`symbolType` `feature_flag`).
3. **Every retained (referenced) item:** files, exports and module-level declarations, with who references them.
4. **Every unused-code finding.**

| Column | Values |
| --- | --- |
| `lineNumber` | first line (the range is in `evidence`); empty for whole files without a line |
| `isUsed` | `true`: referenced in code, or evaluated at runtime. `false`: **only** strong static evidence (stored on the finding). `unknown`: everything else, including flags without references. Empty on the status row. |
| `usageStatus` | code: `referenced`, `confirmed_unused`, `potentially_unused`, `potentially_unreachable`, `unable_to_determine`; flags: `referenced`, `evaluated_at_runtime`, `potentially_unused` |
| `referenceCount` | recognised uses; `0` is a count, **empty means not counted** (convention or entry point, or a kind that isn't counted) |
| `referencedBy` | flags: `file:line` of each reference. Retained items: the importing files. Unused items: only weak references that don't count as uses (for example "imports it but never uses it"). Up to 20, then "… and N more". |
| `confidence` | 0 to 1, two decimals; empty when not computed |
| `evidence` | rule, line range, reasons, limitations and checks; for flags, references, declaration, runtime usage and classification |
| `aiSummary` | the stored AI explanation, or why there is none (AI off, no provider, failed, not applicable) |
| `recommendedAction` | deterministic: never from the AI |
| `reviewStatus` | code findings: `open` / `accepted` / `rejected` / `resolved`; flags: the status of the flag's finding in this repository and branch (`open`, `reviewed`, `ignored`, …), or `no_finding`; retained items: `not_applicable` |
| `removalStatus` | `retained`, `not_proposed`, `requires_review`, `eligible_for_removal`, `proposed_for_removal`, `accepted_pending_pr`, `committed_in_cleanup_branch`, `removed_merged`, `rejected_kept`, `no_longer_detected` |

**Runtime usage in flag rows** comes only from usage imports matched reliably to this repository (see `docs/usage-imports.md`). Evaluations with `enabled=false` count as use: a flag that is always off is still evaluated, so it is never reported as unused because of it. The usage-log import CSV is a separate format.

## Data

| Path                                                      | Contents                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations/{org}/codeFindings/{id}`                   | kind, rule, language, file, symbol, lines, evidence, confidence, usageStatus, isReferenced, isUsed, referenceCount, deletionRisk, limitations, actionable, proposed action, reasons, risks, checked, related locations, redacted snippet, status, rejection reason, resolution, AI summary, scan id and commit. Id derived from repository, branch, kind, file and symbol, so rescans update it. Members read; only the server writes. |
| `organizations/{org}/scans/{scanId}`                      | `coverage`, `codeAnalysis` (modules, analysed, findings, actionable, per kind and language, limitations), `report`                                                                                                                                                                                                                                                                                                                     |
| `organizations/{org}/scans/{scanId}/fileCoverage/{chunk}` | per-file outcome: path, language, status, reason. Server only.                                                                                                                                                                                                                                                                                                                                                                         |
| `organizations/{org}/scans/{scanId}/codeFiles/{id}`       | per-file analysis summary (no file contents). Server only.                                                                                                                                                                                                                                                                                                                                                                             |
| `organizations/{org}/scans/{scanId}/codePaths/{chunk}`    | code-relevant paths on the branch (build output and dependencies excluded). Server only.                                                                                                                                                                                                                                                                                                                                               |
| `patches/{id}` (`kind: "code"`)                           | the proposal: codeFindingIds, title, deletions with exact lines, diff, checks, base commit, artifact hash.                                                                                                                                                                                                                                                                                                                             |
| `pullRequests/{id}` (`kind: "code"`)                      | branch, commits, PR number/URL, status, CI checks reported by GitHub, decision.                                                                                                                                                                                                                                                                                                                                                        |

Audit actions: `code_findings.recorded`, `cleanup.proposed`, `cleanup.accepted`, `cleanup.rejected`, `patch.stale`, `code_finding.explained`, `code_finding.resolved`, `code_finding.reopened`, `report.downloaded`, plus the pull-request actions.

## Code map

```
domain/scans/coverage.ts            file classification, skip/fail reasons, coverage summary
domain/scans/coverage-store.ts      per-file coverage persistence
domain/code-analysis/analyzers.ts   language analyzer registry (JS/TS, Python)
domain/code-analysis/summary.ts     JS/TS per-file facts (imports, exports, unused locals, unreachable code, fingerprints)
domain/code-analysis/python.ts      Python per-file facts and import resolution
domain/code-analysis/cross-file.ts  repository-wide pass, evidence grading, conventions, retained items
domain/code-analysis/status.ts      usage statuses
domain/code-analysis/edits.ts       precise, re-verified edits of one file
domain/scans/code-findings.ts       pipeline hooks (paths, per-file summaries, recording findings, AI batch)
domain/services/code-cleanup-service.ts  propose / accept / reject / reopen / explain
domain/services/pull-request-service.ts  branch from the pinned commit, commit, PR, sync, decline (shared with flag cleanups)
domain/reports/                     CSV rows, generation and storage
app/(app)/cleanup/                  list, finding page, Server Actions
app/api/scans/[scanId]/report       CSV download
scripts/live-scan/                  manual read-only scan of real authorized repositories
```

## Testing

- `tests/unit/unused-code-fixtures.test.ts` runs the production analyzers on two real-source fixture repositories and requires the result to match a hand-written answer key exactly (`tests/fixtures/sample-repos/unused-code-static/expected.json` and `unused-code-dynamic/expected.json`). The static fixture covers used functions (relative imports, a tsconfig alias, a type-only import, a literal `import()`, a JSX event handler), a Next.js page convention, unused imports, declarations, exports and files, unreachable code, an export imported only by an unused import, a name referenced from JSON, decorated classes, specific globs (TypeORM entities and subscribers) and generic tooling globs (Tailwind, tsconfig). The dynamic fixture covers a computed `import()`. Answer-key precision and recall for `isUsed=false` are 1.0 on the static fixture. That is a benchmark on known labels, not a measure of real repositories.
- `tests/integration/unused-code-pipeline.test.ts` scans the static fixture through the real scan pipeline (simulated GitHub). It checks the coverage buckets, the persisted fields, and that the scan makes no GitHub write.
- `tests/integration/controlled-repo.test.ts` scans a controlled repository (nested TS and Python, an alias import, flags in three styles, convention files, a dynamic loader, a malformed file, unsupported languages, a secret, a binary, vendored code) through the real pipeline against the simulated GitHub API, and checks coverage, findings, preserved references, uncertainty, the CSV and what is persisted.
- `npm run scan:live` (with `LIVE_REPOS=owner/name,…`) scans real repositories the GitHub App installation authorizes, read-only, with an in-memory database; it fails if any GitHub write happens. See `scripts/live-scan/README.md`.

## Limitations

- Analysis is per repository: another repository or service using an export can't be seen.
- Glob and decorator handling is heuristic. A glob built at run time (string concatenation), YAML values without quotes, or a framework that registers classes without decorators or configuration isn't recognized. Those files keep whatever grade the other evidence gives them.
- `isUsed=false` means "no use the analysis can recognize and no known doubt". It is not proof that the code never runs.
- Python findings are review-only (no automatic cleanup yet); Python parsing is structural, not a full parser, and refuses files with unbalanced brackets or unterminated strings.
- Inner-scope declarations and parameters aren't analysed; shadowed names in inner scopes count as uses (this only hides candidates).
- Deleting code can make other code unused; that is reported, and found by the next scan, never removed in the same proposal.
- Automated tests use a simulated GitHub API that enforces GitHub's merge rules (`tests/integration/cleanup-merge.test.ts`, the E2E journey). Real repositories have been scanned read-only with `npm run scan:live` (see `docs/PROGRESS.md`); creating branches, commits, pull requests and merges has not been run against a live repository.
