# Cleanup patches

The patch engine turns an approved cleanup into a **reviewable diff**. It only rewrites code it fully understands. Everything else is left unchanged and flagged for manual review.

Generating or approving a patch never changes the repository. Opening a pull request is a separate, later step with its own confirmation.

## Flow

1. **Review the finding.** Triage it on `/findings/[id]` and, if appropriate, **Approve cleanup** (Phase 10).
2. **Generate a patch.** Choose which files to modify (the "approved files"). Only files that reference the flag can be chosen, and only the chosen files are read.
3. **Check the safety gates.** If any gate fails, the patch is recorded as `blocked` with the reasons, and the repository isn't read.
4. **Transform each approved file.** A file is either fully cleaned up or left untouched.
5. **Validate every changed file**, then produce a unified diff.
6. **Store the result.** The diff, per-file results and hashes, the commit the files were read from, and the change set's SHA-256 fingerprint go to Firestore. The complete new contents aren't stored: they're rebuilt from that commit when the patch is approved or a pull request is opened.
7. **Review and decide.** A maintainer reviews the diff and either **approves** it (ticking "I reviewed every change") or **rejects** it with a reason.

## Components

| Component | File | Role |
|---|---|---|
| `TransformationRule` | `domain/patches/rules.ts` | One AST pattern → one text edit, or an "unsafe" verdict. |
| `PatchGenerator` | `domain/patches/generator.ts` | Applies the rules to one file until no flag checks remain, then removes imports that became unused. |
| `PatchValidationService` | `domain/patches/validation.ts` | Independent checks on every changed file. |
| `DiffService` | `domain/patches/diff.ts` | Git-style unified diffs (jsdiff's Myers algorithm) and a parser for the UI. |
| Safety gates | `domain/patches/safety.ts` | Checks that apply to the whole patch, run before any file is read. |
| `PatchService` | `domain/services/patch-service.ts` | Orchestration, artifact storage, approval and rejection, audit. |

JavaScript and TypeScript (`.ts .tsx .js .jsx .mjs .cjs .mts .cts`) are parsed with the TypeScript compiler API. Other languages are reported as `UNSUPPORTED_LANGUAGE` and must be cleaned up by hand.

## Which code path is kept

The kept path is the value production **always** serves: the finding's deterministic `permanentState`.

- If it is `enabled`, the "flag on" path is kept. If it is `disabled`, the "flag off" path is kept.
- Without a permanent state there is no patch (`UNKNOWN_FLAG_VALUE`).
- The engine never guesses, and AI output is never used here.

## Supported transformations

```ts
if (isEnabled("new_checkout")) { newCheckout(); } else { oldCheckout(); }    // → newCheckout();
if (!isEnabled("legacy_flow")) { return fallback(); }  continueFlow();       // → continueFlow();   (flag ON)
if (a) {…} else if (isEnabled("k")) { b(); } else { c(); }                   // → if (a) {…} else { b(); }
const label = isEnabled("k") ? "New" : "Old";                                 // → const label = "New";
isEnabled("k") && track();                                                    // → track();
<main>{isEnabled("k") && <NewBanner />}</main>                                // → <main>{<NewBanner />}</main>
```

- **Recognised checks:**
  - a call whose first argument is the literal key, such as `isEnabled("k")`, `client.variation("k", ctx, false)` or `remoteConfig.getBoolean("k")`
  - lookups `flags["k"]` and `flags.k`, on objects named `flags`, `features`, `featureFlags` or `toggles`
  - any of these negated (`!`, `!!`), wrapped in parentheses, or compared with `true` or `false`
- **Nested checks:** checks of the same flag inside each other are resolved over repeated passes (up to 10).
- **Unused imports:** removed only if the cleanup made them unused. An import that was already unused, a side-effect import (`import "x"`) or a re-exported name is never touched.

### Formatting

Edits are applied to the original text, so everything outside an edit stays byte-for-byte identical. In particular:

- **Whole statements** are replaced or removed line by line, with no leftover blank lines.
- **Kept branches** are re-indented to the surrounding level. Comments and blank lines inside them are preserved.
- **Line endings** (CRLF or LF) and tabs or spaces are preserved.
- **Comments just above** a removed check are kept, since they are unrelated text.

## Never modified automatically

**Patch-level gates.** If any of these fail, no patch is generated:

| Code | When |
|---|---|
| `NOT_ELIGIBLE_CLASSIFICATION` | The effective classification isn't Possibly Stale, Abandoned or Unused. |
| `FINDING_NOT_TRIAGED` | The finding is ignored, snoozed, rejected or resolved. |
| `LOW_CONFIDENCE` | Confidence is below `analysis.autoCleanupMinConfidence` (default 0.8). |
| `INCOMPLETE_USAGE_DATA` | There is no usage data, the window is shorter than `cleanup.minUsageWindowDays` (default 30), or there are fewer than `analysis.minEvaluations` evaluations (default 100). |
| `UNKNOWN_FLAG_VALUE` | Production doesn't serve one value permanently. |
| `CONFLICTING_ENVIRONMENTS` | An environment serves a different value than production (threshold: `analysis.permanentStateRatio`). |
| `PROTECTED_FLAG_TYPE` | The flag is a kill switch, permission or operational flag. |
| `HIGH_RISK` | Risk is high or critical. |
| `NO_CODE_REFERENCES` / `REFERENCES_INCOMPLETE` | There is nothing to change, or not every reference is recorded. |
| `TOO_MANY_FILES` | More files were selected than `cleanup.maxFilesPerPatch` (default 20) allows. |

**File-level checks.** A file that fails one of these is left completely unchanged and listed for manual review:

| Code | When |
|---|---|
| `DYNAMIC_FLAG_NAME` | A flag-looking call with a computed name, such as `isEnabled(name)` or `` isEnabled(`x_${v}`) ``. |
| `MULTIPLE_CONDITIONS` | The flag is combined with other logic: `flag && user.beta`, `a \|\| flag`, `flag === "on"`. |
| `UNSUPPORTED_REFERENCE` | The value is stored, passed, returned or read from `process.env`. Env values are strings, and `"false"` is truthy. |
| `PARSE_ERROR` | The original file has syntax errors. |
| `PUBLIC_API_IMPACT` | A `.d.ts` file, a file matching `cleanup.publicApiPaths`, or a check inside an exported module-level value (`export const`, `export default`, a field of an exported class). |
| `UNREACHABLE_CODE` | The kept branch always exits, which would strand the code after it. |
| `SCOPE_CONFLICT` | Unwrapping the branch would redeclare a name in the enclosing scope. |
| `MULTILINE_TEMPLATE` | Re-indenting would change a multi-line template literal. |
| `NON_BLOCK_PARENT` | The check is the brace-less body of another statement, and it would leave more or fewer than one statement. |
| `UNSUPPORTED_LANGUAGE`, `FILE_TOO_LARGE` (over 512 KB), `FILE_UNREADABLE` | |

Any issue in a file skips the whole file; partial cleanups are never made. A patch with skipped files has the status `needs_review` and can't be approved.

## Validation

Every changed file must pass all of these checks before its patch can be `ready`:

- `APPROVED_FILE`: the file was selected.
- `SYNTAX_VALID`: the new file has no syntax errors (TypeScript Program API).
- `FLAG_REMOVED`: no reference to the key remains.
- `NO_NEW_IDENTIFIERS`: the change introduces no identifier that wasn't in the original.
- `ONLY_REMOVALS`: every added diff line is a re-indented or shortened copy of removed code. Unrelated or new code fails.
- `DIFF_NOT_EMPTY`.

**Not run, and reported on every patch as such** (`validation.skipped`, shown under the checks),
because they would execute repository code or need its dependencies installed:
- type checking
- the repository's tests and scripts (CI on the pull request runs them)
- other files' uses of removed code (only the selected files are read)

A `ready` patch has passed the static checks above. That isn't a claim that the change is safe;
CI and the human reviewer are the remaining gates.

## Base commit and stale bases

- **Generation** resolves the branch head once, records it as `baseCommitSha`, and reads every
  selected file at that commit. The scan's commit is recorded as `scanCommitSha`. When they differ,
  the patch carries the warning `BASE_MOVED_SINCE_SCAN`: it's built from the current files, and the
  reviewer should check it against the latest code.
- **Approval** re-reads each changed file on the branch. If any differs from the content the patch
  was generated from, approval is refused and the patch must be regenerated. Branch moves that
  don't touch the patched files don't block it.
- **Pull request creation** checks the same again (`BASE_CHANGED`) before creating the branch.
  Nothing is ever pushed to the target branch; changes go to a new cleanup branch.

## Paths and artifact integrity

- File paths must be safe repository-relative paths: no absolute paths, `..` or `.` segments,
  backslashes, control characters or `.git/`. A finding pointing elsewhere produces a `blocked`
  patch (`UNSAFE_PATH`) without reading the repository.
- Loading an artifact (approval, PR creation) verifies its own SHA-256, then that it belongs to
  the patch's organization, finding, flag and repository, and that it changes **exactly** the
  files reviewed as changed. Each file's original and new hashes must match the review record, and
  each new content must match its hash. Anything else is refused as an unexpected change.

## Duplicate requests

Regenerating supersedes earlier patches for the finding. Earlier patches are read inside the
transaction that writes the new one, so concurrent requests (for example a double click)
serialise and exactly one patch stays active (emulator-tested).

## Storage and security

- **Patch documents.** `organizations/{org}/patches/{patchId}` holds the status, gate results, per-file results, validation, the diff (at most 200,000 characters, flagged when truncated), artifact metadata, and who generated, approved or rejected it. Members can read it; only the server can write it.
- **Change sets (no file storage).** `artifact` on the patch holds only the SHA-256 fingerprint of the change set (`path` is empty). Approval and pull-request creation rebuild the new contents from `baseCommitSha` (an immutable commit) with the same engine and settings.
  - The rebuild must reproduce the fingerprint and every per-file hash, or it is refused ("generate a new patch"). That covers a tampered record, another engine version, or changed cleanup settings.
  - A patch whose files weren't read from a pinned commit is `needs_review` (`NO_BASE_COMMIT`) and can't be approved.
  - The pull request commits exactly the rebuilt contents.
- **Regenerating** marks earlier patches for the finding as `superseded`.
- **Approval requires all of:**
  - the `cleanup.approve` permission
  - the patch is `ready`
  - the finding's cleanup is approved
  - the finding hasn't been re-analysed since the patch was generated
  - an intact artifact
  - explicit confirmation of the reviewed diff
  - a different person from the generator, when `general.requireDistinctApprover` is set
- **Permissions:** generating needs `patches.generate`; approving and rejecting need `cleanup.approve`. Both belong to maintainers and admins.
- **Audit:** `patch.generated`, `patch.approved` and `patch.rejected`, with no file contents.

## Limitations

- Only JavaScript and TypeScript are transformed.
- Flag checks must use the literal key. Wrapper functions with other argument positions and aliases are reported as unsupported references.
- Ternaries and `&&` used as values (not statements or JSX) are left for manual review.
- Formatting is preserved but not re-formatted. If your project uses a formatter, run it in the pull request.
- There is no settings UI for the `cleanup` section yet.
