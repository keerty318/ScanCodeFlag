# Cleanup pull requests

A cleanup pull request is the last step of the cleanup flow. It is **only** created after a person explicitly approves it, and only from a diff that someone already reviewed and approved.

## Flow

| # | Step | Who | Where |
|---|---|---|---|
| 1 | Review the finding and **Approve cleanup** | maintainer / admin | `/findings/[id]` → Actions |
| 2 | **Generate cleanup patch** for the selected files | maintainer / admin | Cleanup patch card |
| 3 | System generates and validates the diff | server | [patches.md](patches.md) |
| 4 | **Approve patch** after ticking "I reviewed every change" | maintainer / admin | Cleanup patch card |
| 5 | **Create pull request**: tick "I approve creating this pull request" and type the flag key | maintainer / admin | Cleanup patch card |
| 6 | Create the branch `ffm/cleanup-<flag>-<id>` from the base branch | server | GitHub |
| 7 | Commit the approved file contents (one commit) | server | GitHub |
| 8 | Open the pull request (optionally as a draft) | server | GitHub |
| 9 | Store the PR metadata | server | Firestore `pullRequests` |
| 10 | Sync the status: open, closed, merged. Merging resolves the finding. | server | `/pull-requests` |

## Explicit approval

`PullRequestService.create` refuses unless **all** of these hold. When any check fails, nothing is sent to GitHub and no PR document is stored.

- **Permission:** the caller has `pr.create`; viewers and other organizations are refused.
- **Explicit approval:** the input contains `approve: true` and a `confirmFlagKey` equal to the flag key. The UI sends these only after the user ticks the approval box and types the key.
- **Approved diff:** the patch status is `approved`, so a reviewer already approved this exact diff.
- **Approved cleanup:** the finding is still `approved`. A later rejection blocks PR creation.
- **Current analysis:** the finding hasn't been re-analysed since the patch was generated.
- **Intact artifact:** the stored patch artifact still matches its recorded SHA-256 hash.
- **Unchanged base branch:** checked against GitHub before anything is written. Every file must still match the content the diff was generated from; otherwise the PR fails with `BASE_CHANGED` and nothing is committed.

No code path creates a PR automatically: there are no schedulers, webhooks or AI triggers for it. The approval is audited (`pull_request.approved`) together with the person, the patch, the artifact hash and the draft option.

## Reliability

- **One PR per patch.** The PR ID is derived from the patch ID, so double clicks and repeated approvals return the existing PR.
- **Resumable steps.** `branchCreated`, `headCommitSha` and `externalNumber` are stored as each step completes. A retry continues where it stopped: it never re-creates the branch or re-commits after a successful commit.
- **Interrupted runs.** If an interrupted attempt already created the branch, the branch name is unique to the patch, so the existing branch is reused.
- **Failures.** A failure sets the status to `failed` with `{ code, message }`. Provider messages come from our GitHub client and contain no tokens; unexpected errors show a generic message.
- **Retries.** Retrying from `/pull-requests` or the finding page requires the same checks, is allowed up to 5 attempts, and is not available after `BASE_CHANGED`. In that case, generate and approve a new patch.

## Stored metadata

`organizations/{org}/pullRequests/{pr-<patchId>}`:

| Field | Meaning |
|---|---|
| `repositoryId`, `repositoryFullName` | the repository |
| `baseBranch`, `headBranch` | the PR's target branch and the cleanup branch |
| `headCommitSha` | the cleanup commit |
| `externalUrl`, `externalNumber` | the PR on GitHub |
| `status` | `creating`, `open`, `merged`, `closed` or `failed` |
| `title`, `description` | exactly what was sent to GitHub |
| `findingId`, `patchId`, `flagId`, `flagKey`, `filesChanged` | where the PR came from |
| `requestedBy`, `approvedBy`, `approvedAt` | the explicit approval |
| `error`, `attempts` | failure details |
| `mergedAt`, `closedAt`, `lastSyncedAt`, `createdAt`, `updatedAt` | timestamps |

Members can read these documents; only the server writes them (Firestore rules).

## PR content

`domain/pull-requests/body.ts` builds the title `chore(flags): remove stale feature flag <key>` and a Markdown body with these sections:

- **Summary:** the repository, the base branch, which code path is kept, and the change size.
- **Removed flag:** the key, the kept value, the classification (noting any reviewer override) and the score.
- **Files changed:** per-file `+/−`, transformations and removed imports.
- **Evidence:** usage per environment, code references, reason codes and the deterministic explanation.
- **Risk assessment:** risk, confidence, safety checks and the potential-impact lines.
- **Validation results:** each automated check, with any failures.
- **Rollback guidance:** close before merging; after merging, revert the merge commit (`git revert -m 1 <merge-sha>`) and redeploy. Keep the provider flag serving the kept value until the change is deployed everywhere.
- **Finding:** a link to `APP_URL/findings/<id>`, or the finding ID when `APP_URL` isn't set.

Flag keys and paths are rendered as code spans with backticks neutralised. Free text has Markdown and HTML control characters escaped and `@mentions` defused, so repository content can't inject links or ping people. The body is capped at 60,000 characters.

## Status synchronisation

- `sync(pr)` reads the PR from GitHub and maps its state to `open`, `closed` or `merged`. Merged is final. Each change is audited as `pull_request.status_changed`.
- When a PR merges, an `approved` finding becomes `resolved`, with the PR number as the reason. This is audited as `finding.resolved`.
- `syncStale(org)` refreshes up to 10 open PRs not synced in the last 5 minutes. It runs as a best effort whenever `/pull-requests` loads; background changes are recorded as `system:pr-sync`.
- Maintainers can **Sync** any open or closed PR from the list.
- GitHub webhooks for instant updates are a future improvement.

## `/pull-requests`

- **Table:** flag (linking to the finding), status, the GitHub PR link (https only, opens in a new tab), `head → base` branches, the short commit SHA, and the last update. Failed rows show their error.
- **Filters:** status tabs for All, Creating, Open, Merged, Closed and Failed.
- **Actions:** **Retry** (confirmation dialog) and **Sync**, for maintainers and admins only.

## Audit log

| Action | When |
|---|---|
| `pull_request.approved` | explicit approval; PR document created |
| `pull_request.opened` | PR opened (number, URL, branch, commit) |
| `pull_request.failed` | a step failed (step, code, retryable) |
| `pull_request.retried` | a failed creation was retried |
| `pull_request.status_changed` | sync found a new status |
| `finding.resolved` | the finding was resolved by a merge |

## Configuration

- **GitHub App permissions:** Contents (read and write) and Pull requests (read and write). See [github-setup.md](github-setup.md).
- **`APP_URL`** (optional, server-only): the public URL of this app, used for the finding link in PR bodies.

## Testing

- `tests/unit/pull-request-workflow.test.ts` uses an in-memory mocked GitHub. It covers:
  - the approval gate (no provider calls without approval)
  - the order of steps and the stored metadata, the PR body, drafts and idempotency
  - the base-changed guard, failures and resumable retries, an existing branch, and the attempt limit
  - generic error messages, a missing provider, and status sync (merged resolves the finding, closed and reopened, background sync, permissions)
  - PR body escaping
- One test drives the real `GitHubRepositoryProvider` against a mocked GitHub REST API: the installation token, contents, refs, trees, commits, pulls and status.
- `tests/unit/pull-requests-ui.test.tsx` covers the table, the retry and sync visibility, https-only links, and the confirmation dialog: approval tick and exact typed key required.

## Accepting (merge) and declining

**Accept** (`PullRequestService.accept`, permission `pr.merge`, maintainers and admins) merges on
GitHub only after every check passes. In order:

1. The PR is open and wasn't declined, and no other merge of it is in flight (`mergeStartedAt`,
   2-minute lock against double clicks and retries). The typed confirmation matches: the flag key
   for flag cleanups, the **target branch name** (e.g. `main`) for code cleanups.
2. The patch is still the approved one, with the same artifact hash as when the PR was opened.
3. The repository's identity is re-verified.
4. GitHub's current PR has the same base and head branches.
5. The head is still the **reviewed commit**. If anyone pushed afterwards: `HEAD_MODIFIED`, nothing merged.
6. The PR isn't a draft, and GitHub reports it mergeable with `mergeable_state` `clean` (or
   `has_hooks`). `blocked` (required reviews or checks), `behind`, `dirty` (conflicts) and
   `unstable` are refused with an actionable message. `unknown` asks to retry.
7. Code cleanups: the target branch still points at the **analysed commit** (`TARGET_MOVED`
   otherwise: new code could use what the cleanup deletes; rescan).
8. The App installation has Contents: write (`APP_PERMISSION_MISSING`).
9. The organization's **merge policy** (Settings → Merge policy, `settings/cleanup`): failing or
   running CI checks block (`requirePassingChecks`, default on); named required checks must have
   passed (`requiredCheckNames`); when GitHub reports no checks at all, merging needs an explicit
   "merge without checks" acknowledgement (`allowMergeWithoutChecks`, default on) or is refused.
10. The merge method is one the repository allows (the preferred one if allowed, else squash,
    merge, rebase in that order).

The pure evaluation is `domain/pull-requests/merge-policy.ts` (`assessMerge`); the blockers are
stored on `mergeReadiness` and shown on `/pull-requests/{id}`.

The decision (`accepted`, by whom, when) is then recorded, and the merge is requested **pinned to
the reviewed head SHA**, so GitHub itself refuses it if the branch moved. ScanCodeFlag then
reads the pull request back from GitHub: `merged`, `mergeCommitSha`, `mergedAt`, `mergedBy` and
`mergeMethod` are written only when GitHub reports it merged (`MERGE_UNCONFIRMED` otherwise). A
refused merge (for example a 405 from branch protection) leaves the PR open, stores GitHub's reason
in `mergeError`, clears the lock, and audits `pull_request.merge_failed`. A merged pull request is
never reverted automatically.

**Decline** (`PullRequestService.decline`, same permission) never merges. The PR is verified on
GitHub first, then optionally closed there (`closeOnGitHub`); otherwise it stays open for
discussion. The patch is rejected and the finding's cleanup marked rejected, so ScanCodeFlag can't
merge or reuse it. Nothing is reverted on any branch. A PR already merged on GitHub can't be
declined; its merge is recorded instead.

Stored on `pullRequests`: `decision`, `decidedBy`, `decidedAt`, `decisionReason`,
`mergeCommitSha`, `remoteHeadSha`, `mergeableState`, `mergeError`, `artifactSha256`, plus the
existing branches, SHAs, number, URL and status.

## Real pull request on a disposable repository

`npm run verify:github-pr-live` runs the production scan, cleanup and pull-request services against **one** repository you authorized. It is never part of `npm test`.

```
LIVE_PR_REPO=owner/name LIVE_GITHUB_ALLOW_WRITES=yes LIVE_PR_REPO_IS_DISPOSABLE=yes npm run verify:github-pr-live
```

**What it does:** scans the default branch, proposes the deletion of one strong finding (`LIVE_PR_SYMBOL` picks it), accepts it, and checks the result against what GitHub reports:
- the PR is open, from a `scancodeflag/cleanup-*` branch, against the default branch, and **not merged**;
- the PR's head SHA equals the stored commit;
- GitHub's compare lists exactly the approved files;
- the default branch's SHA is unchanged.

**What is real and what isn't:**
- **Real:** GitHub (App token, branch, commit, pull request, CI checks).
- **In memory:** Firestore and Storage; nothing is written to the Firebase project.
- **Off:** AI (no AI calls).

**Write allowlist:** every GitHub write is checked before it is sent. Only installation tokens, git blobs, trees and commits, creating or fast-forwarding a cleanup branch, and opening a PR from a cleanup branch are allowed, and only for `LIVE_PR_REPO`. Merges, deletes and writes to any other ref are refused.

**Report:** `<os temp>/scancodeflag-live-pr/report.json` (never secrets).

**Cleanup afterwards:** close the PR and delete the branch on GitHub. The harness never does either.

The service also refuses to commit to anything but a cleanup branch (`UNSAFE_HEAD_BRANCH`), even when a stored record names the base branch.

## Webhooks

`POST /api/integrations/github/webhook`:

- **Authentication:** only the HMAC signature (`X-Hub-Signature-256`) over the raw body, compared
  in constant time. Refused with 503 while `GITHUB_WEBHOOK_SECRET` is unset; payloads over 1 MB are
  rejected.
- **`pull_request`, `check_suite` and `check_run`** events only trigger a re-read of the named PRs
  from GitHub with the installation token. The payload's state is never trusted.
- **`installation`** (`deleted`, `suspend`, `unsuspend`) updates the linked integration.
- **Duplicates:** each delivery is recorded in `githubWebhookDeliveries/{id}` (server-only) once
  processed, so redeliveries are skipped. A failed delivery returns 500 and can be redelivered from
  GitHub.

## Testing (this phase)

`tests/unit/pull-request-decisions.test.ts` drives the real service against a simulated GitHub
that enforces head-pinned merges, mergeability and protection refusals:
- merge success
- pushed-after-review heads
- `blocked` / `behind` / `dirty` / `unstable` / `unknown`
- 405 protection refusals, missing permissions and API failures
- changed patches, retargeted bases, declines with and without closing
- webhooks: payloads not trusted, duplicates, unknown installations, check events, installation
  events
- the real GitHub provider's merge/close requests (mocked HTTP)

The emulator suite records a merge on real Firestore with a fake provider. **No real GitHub repository has been merged
by these tests.**
