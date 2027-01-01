# End-to-end verification (Phase 7, 2026-10-25)

What was run, against what, and what is still unverified. Kinds of evidence, strongest first:

- **Browser E2E:** Playwright against `next dev` and the Firebase Emulator Suite (Auth, Firestore, Storage). GitHub is a local mock server (`tests/e2e/mock-github-server.mts`); real GitHub is never contacted.
- **Emulator:** production services on real Firestore and Storage emulators.
- **Integration / unit:** production code with in-memory stores. GitHub is either a simulated provider that enforces GitHub's rules, or the real `GitHubRepositoryProvider` against mocked HTTP.
- **Not run:** needs configuration this environment doesn't have.

**No real GitHub account, installation or repository was used.** The GitHub App credentials are not configured. Nothing was ever merged into any repository.

## Results (final run, 2026-10-25)

| Check | Result |
| --- | --- |
| `npm run typecheck`, `npm run lint` | clean |
| `npm test` (unit + integration) | 72 files, 1,007 passed |
| Functions: typecheck, build, tests | clean, built, 5 passed |
| `npm run test:emulator` | 26 passed |
| `npm run test:rules` | 32 passed |
| `npm run build` | succeeded; no secret names or keys in `.next/static` |
| `npm run test:e2e` | 58 passed, two consecutive runs (the baseline run had 1 failure, explained below) |
| `npm run verify:github-live` | **not run**: no GitHub App credentials (it refuses to start) |

## Required workflow

| #     | Step                                          | Evidence                                                                                                                                                        | Kind                                                             |
| ----- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1     | Sign in                                       | `e2e/auth.spec.ts` (register, log in or out, deep links, Google via emulator), `e2e/journey.spec.ts` 1–2                                                        | Browser E2E                                                      |
| 2     | Connect a GitHub test account                 | `unit/github-routes.test.ts` (install + callback routes), `integration/github-multi-account.test.ts` (two accounts and installations on a simulated GitHub API) | Integration; **live not run**                                    |
| 3     | Import a repository with known flags          | `github-multi-account` (import via installation), `emulator/persistence.test.ts` (import persisted)                                                             | Integration + emulator; **live not run**                         |
| 4     | Real scan at a recorded commit                | `unit/scan-commit-pinning.test.ts`, `emulator/persistence.test.ts` (fixture repository scanned on Firestore), journey 7–8 (mock GitHub)                                | Emulator + browser (demo source); **GitHub source live not run** |
| 5     | Flag detection and source references          | `integration/flag-inventory.test.ts` (hand-written expectations), `unit/config-files.test.ts`, `unit/detection-engine.test.ts`                                  | Integration                                                      |
| 6     | Import usage logs                             | journey 6 (CSV upload in the browser), `unit/usage-import-service.test.ts`, emulator usage import                                                               | Browser E2E + emulator                                           |
| 7–8   | Scoring, KEEP / REVIEW / CLEANUP              | `unit/staleness-evidence.test.ts`, `unit/health-analysis.test.ts`, journey 17 (review-based evaluation page)                             | Unit + browser                                                   |
| 9     | Open a finding and its evidence               | journey 10, `unit/scan-evidence-card.test.tsx`                                                                                                                  | Browser E2E                                                      |
| 10–11 | Generate a patch; exact diff and validation   | journey 11–12 (diff lines asserted), `unit/patch-safety.test.ts`, `unit/patch-engine.test.ts`                                                                   | Browser E2E + unit                                               |
| 12    | Create a GitHub PR                            | journey 13 (simulated provider), `unit/pull-request-workflow.test.ts` (real provider, mocked HTTP)                                                              | Browser (simulated) + unit; **live not run**                     |
| 13    | Accept → authorised merge                     | journey 14 (UI → server accept → simulated merge, confirmed after reload), `unit/pull-request-decisions.test.ts`, emulator accept                               | Browser (simulated) + emulator; **live not run**                 |
| 14–15 | Second PR, declined, not merged               | journey 14b (decline + close, persisted after reload; the first PR is still the only merged one), `pull-request-decisions`                                      | Browser (simulated); **live not run**                            |
| 16    | Firestore reflects actual states              | `emulator/persistence.test.ts` (repository, scan, findings, patch, PR, decision, audit read back through a second client)                                       | Emulator                                                         |
| 17    | Organization isolation and roles              | `security/firestore.rules.test.ts`, `security/storage.rules.test.ts`, `github-multi-account`, `pull-request-decisions` (role and organization denials)          | Rules emulator + integration                                     |
| 18    | Retries don't duplicate scans, patches or PRs | emulator (idempotent scan key, concurrent patch requests), `pull-request-workflow` (one PR per patch), `pull-request-decisions` (repeated accept/decline)       | Emulator + unit                                                  |

## Additional tests

| Area                                       | Evidence                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication failures                    | `e2e/auth.spec.ts` (wrong password, duplicate account, unsafe `next`), `e2e/smoke.spec.ts` (forged session cookie), `unit/security-session-route.test.ts`         |
| Revoked GitHub authorization               | `github-multi-account` (uninstall and suspension recorded), `pull-request-decisions` (installation webhook events)                                                |
| Repository permission failures             | `github-multi-account` (403 / 404 / 503 through the real provider), `pull-request-decisions` (missing merge permission)                                           |
| Invalid usage logs                         | `unit/usage-import-service.test.ts`, `unit/usage-ingestion.test.ts`, `unit/imports-ui.test.tsx`                                                                   |
| Missing AI configuration / AI failure      | `unit/scan-lifecycle.test.ts` (`AI_UNAVAILABLE`, `AI_FAILED`, `AI_PARTIAL_FAILURE`), `unit/ai-service.test.ts` (timeouts, rate limits, invalid JSON, missing key) |
| Stale base commit                          | `unit/patch-safety.test.ts` (approval refused), `pull-request-workflow` (`BASE_CHANGED`)                                                                          |
| Modified PR after approval                 | `pull-request-decisions` (`HEAD_MODIFIED`, nothing merged)                                                                                                        |
| Failed required checks / branch protection | `pull-request-decisions` (`blocked`, `unstable`, `behind`, `dirty`, and a 405 refusal at merge time)                                                              |
| Duplicate webhook delivery                 | `pull-request-decisions` (skipped), `unit/github-webhook-route.test.ts` (signature, size, no secret)                                                              |
| Firestore and Storage rules                | `npm run test:rules`                                                                                                                                              |
| Refresh and persisted data                 | journey 14 / 14b (`page.reload()`), emulator second-client reads                                                                                                  |
| Loading, empty and error states            | UI unit tests (`scans-ui`, `dashboard-ui`, `add-repository-dialog`, `github-ui-states`, `imports-ui`)                                                             |

## Found and fixed during this phase

- **Credentials could land in the URL (security).** Clicking _Sign in_ before React hydrated
  submitted the login form natively as a GET. The baseline E2E run recorded
  `/login?email=…&password=…`. Auth forms now use `method="post"`, and their submit buttons stay
  disabled until hydration (`hooks/use-hydrated.ts`). A server-render test asserts both.
- **An auth E2E test typed before hydration** (the inputs were then reset). It now waits for the
  enabled button.

## Still needs configuration

- **GitHub App:** five `GITHUB_APP_*` values, `GITHUB_WEBHOOK_SECRET`, the webhook URL and events,
  and the Checks read-only permission (`docs/github-setup.md`).
  - Then run `npm run verify:github-live` against a repository whose name contains
    `scancodeflag-test` (`LIVE_GITHUB_*` variables, explicit write consent). It reads at a commit,
    branches, commits, opens a PR and merges it (pinned to the head), and opens a second PR and
    closes it.
  - Then the manual two-account checklist (§5 of `docs/github-setup.md`).
- **Firebase production:** a service-account key (or ADC) for `scancodebase`, and enabling the
  Google provider if wanted. Every E2E run used the emulators.
- **AI:** the provider key and model. AI also can't be enabled from the UI yet (no settings page).
