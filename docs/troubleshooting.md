# Troubleshooting

## GitHub connection and repository import

The full table of GitHub messages is in [github-setup.md](github-setup.md#troubleshooting). The most common problems:

- **The Connect GitHub dialog asks for a username or email, or "Send verification code" never finishes.**
  - That dialog was removed. You are looking at a page, or a dev server, from before the change.
  - Restart the server and reload the page. The current dialog asks for nothing and continues on GitHub.
- **`UnrecognizedActionError: Server Action "…" was not found on the server`.**
  - The page in the browser came from an older build: Server Action ids change when the code is rebuilt or redeployed.
  - The GitHub components now report this as "ScanCodeFlag was updated since this page was opened. Reload the page and try again." Other workspace pages show a **Reload** button.
  - Reload the page. If a freshly loaded page still fails, stop `npm run dev`, delete `.next`, and start it again.
- **"The GitHub connection link expired or was tampered with".** The connection must finish within 10 minutes, once, in the browser that started it. Start again from **Connect GitHub**.
- **`redirect_uri_mismatch` on GitHub.** The App's Callback URL list must contain exactly `https://<your-domain>/api/integrations/github/callback` (and `http://localhost:3000/api/integrations/github/callback` for local development).
- **GitHub App credentials (HTTP 401).** Run `npm run check:env -- --probe-github` (read-only). It reports whether GitHub accepts the private key for `GITHUB_APP_ID`.
- **No repositories listed.** The installation has no repositories selected for your account. On GitHub, open the App's installation, use "Repository access", then connect again.

## Scans

- **"Scan repository" shows "Something went wrong… (Reference …)" or "The database isn't fully set up: a Firestore index…".**
  - On a real Firebase project, this means the composite indexes from `firebase/firestore.indexes.json` haven't been deployed: the duplicate-scan check needs one. Run `npm run deploy:indexes -- --project <id>` and wait until the indexes show **Enabled** in the console.
  - The server log line with the same reference names the error (`Firestore index missing`).
  - The emulators don't need indexes, so this never appears in local emulator runs or in the automated tests.
- **"A scan of main is already in progress."** Wait for it, or cancel it on the scan page.

## AI and report warnings on a scan

- **`AI_SUMMARY_FAILED` / `AI_CODE_FAILED`: "the configured AI provider rejected its API key".**
  - Run `npm run check:env`. It names the provider and endpoint in use, never the key.
  - A Google key (`AIza…` or `AQ.…`) must go to Gemini. With `AI_PROVIDER_BASE_URL` empty, a Google key now selects Gemini automatically. An explicit `AI_PROVIDER_BASE_URL` pointing at OpenAI is refused before the key is sent.
  - If the endpoint is right and it's still rejected, the key is invalid or restricted. In Google AI Studio, check that the key exists and that its API restrictions allow the Generative Language API.
  - Set `AI_PROVIDER_REASONING_EFFORT=none` for `gemini-2.5-flash`, or replies can be cut off (`token_limit`).
  - Restart the server after editing `.env.local`.
- **`REPORT_FAILED`: "the Cloud Storage bucket … doesn't exist".** Only with `REPORT_STORAGE=firebase` (the optional report cache). Set `REPORT_STORAGE=none` (the default) and restart: reports are generated on download and nothing else uses Storage. Or create the bucket (Firebase console → Storage; new default buckets need the Blaze plan).
- **`NO_USAGE_DATA`.** No usage logs were imported for the repository, so runtime usage is reported as unknown (never as zero). Import CSV or JSON logs on **Imports** to add evidence.

## Local environment

- **Check configuration:** `npm run check:env`. It prints variable names only, never values.
- **Emulators:** `npm run dev:emulators` runs the app against the Firebase Emulator Suite. Tests use the ports in `firebase.test.json`, so they don't clash with a running dev emulator.
