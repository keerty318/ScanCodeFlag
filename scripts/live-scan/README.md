# Live scan (manual, read-only)

Scans real repositories that the GitHub App installation authorizes, with the production scan pipeline, and writes a summary and the CSV report to a temporary folder. It is never part of `npm test`.

```bash
LIVE_REPOS=owner/name,owner/other npm run scan:live
```

- Credentials come from `.env.local` (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`); they stay in memory and are never printed.
- Only the repositories listed by a non-suspended installation of the App can be scanned; anything else is reported as not authorized and skipped. Installations are listed with the same validated lookup as `verify:github-pr-live` (`lib/integrations/github/installations.ts`): pagination, suspended installations skipped, and clear errors for HTTP failures, invalid JSON, unexpected response shapes and network failures (nothing is scanned then).
- Read-only: any GitHub call other than a `GET` (or minting the installation token) is refused before it is sent, and the run also fails afterwards if one happened. Nothing is written to Firestore or Storage (an in-memory database and file store are used).
- Output: `<os temp>/scancodeflag-live-scan/` — `authorized.json` (repositories the installation authorizes), `summary.json` (status, commit, coverage, findings, warnings, errors per repository) and one CSV per scan.
- AI enrichment isn't exercised (no provider is configured in the harness).
