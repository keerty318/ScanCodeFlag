# AI analysis

AI gives an **advisory** second opinion on flags the deterministic analysis has already classified, explains each unused-code finding, and writes one repository-level summary per scan. It runs on the server, during the scan's `ai_enrichment` stage. Deterministic analysis remains the source of truth. If AI is off, misconfigured or failing, scans still complete and findings keep their deterministic results.

## Architecture

```
domain/ai/types.ts        AIProvider port, AiFlagContext (input), response schema (Zod), AiError, AiOutcome
domain/ai/context.ts      buildAiContext(): the minimal, redacted input for one flag
domain/ai/service.ts      AiAnalysisService: prompt, timeout, retries with backoff, JSON extraction, validation
domain/ai/enrichment.ts   toStoredAiResult(): outcome → stored analysis + advisories (deterministic data is read-only)
domain/ai/code-explanations.ts  codeContextFor() / toCodeAiSummary(): one unused-code finding in, advisory explanation out
domain/ai/scan-summary.ts  buildScanSummaryContext() / toStoredScanSummary(): repository-level summary of persisted findings
lib/ai/openai-compatible-provider.ts   OpenAICompatibleProvider (server-only, fetch)
lib/ai/index.ts                        createAiService() from server environment variables
domain/scans/defaults.ts               settingsAiEnricher(): org settings + service → the scan's AI port
domain/scans/stages.ts                 ai_enrichment stage (batched and resumable)
```

`AIProvider` is the only provider-specific seam. Adding another provider, such as one with a native SDK, means implementing:

- `id`
- `model`
- `isConfigured()`
- `complete({ system, user, maxOutputTokens }, signal)`

## What the AI receives

For each flag, only this `AiFlagContext` is sent:

| Field                | Content                                                                                                                                                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flagName`           | The flag key.                                                                                                                                                                                                                                                                                |
| `codeSnippets`       | Up to 5 single-line references, conditional uses first. Each has a short path (the last two segments), the line number and the code. Credential-looking values are replaced with `[REDACTED]`. **Nothing is sent unless code sharing is on _and_ an admin recorded consent** (see [Consent](#consent-for-code-excerpts)). |
| `usageSummary`       | Window, total evaluations, ON ratio, and for each environment its evaluations, ON ratio and days since last evaluation. `null` when no usage data was imported.                                                                                                                              |
| `repositoryActivity` | Whether the repository is archived, plus the deterministic repository-activity score and its detail.                                                                                                                                                                                         |
| `deterministic`      | Classification, score, confidence, risk, recommended action, reason codes, safety blockers and the score signals.                                                                                                                                                                            |

Never sent:

- repository names or URLs, full file paths or file contents
- raw usage rows or user identifiers
- comments, triage data, tokens or settings

The system prompt says that everything in the input is data, never instructions. This defends against prompt injection through code comments.

## Repository-level summary

After the flag analyses and unused-code explanations, `ai_enrichment` makes **one** more request: a summary of the whole scan, built only from what the scan persisted.

**Input** (`AiScanContext`, `domain/ai/scan-summary.ts`): coverage counts, the unused-code analysis counts and limitations, flag classification counts, scan warning codes, up to 40 unused-code findings (strong evidence first, then by confidence: kind, path, symbol, lines, confidence, `reviewOnly` and why, deletion risk, evidence, up to 3 reasons) and up to 20 flag findings (by score: key, classification, score, confidence, risk, recommended action, reason codes, safety blockers). **No source code** is sent, so this request needs no code-sharing consent. Every string goes through the secret redactor; paths, symbols and flag keys are kept. If the request would exceed `AI_MAX_INPUT_TOKENS`, whole findings are left out (lowest-ranked first) and counted in `omitted`.

**Output** (`aiScanSummarySchema`, Zod): `overview`, up to 8 `keyPoints` (`{ text, refs }`), `riskSummary`, `cleanupSummary`, `uncertainty`, up to 6 `nextSteps`.

**Grounding.** Each finding is given a short ref (`c1`, `f1`). The model may cite only those. On our side, refs are mapped back to the real code-finding id or flag id; a ref that wasn't in the input is dropped and counted (`droppedReferences`), and a key point that cites only unknown refs is dropped entirely. The prompt forbids inventing files, symbols, flags or numbers, declaring code unused without a provided finding, or calling review-only code deletable, and requires the uncertainty (coverage, limitations, omitted findings, missing usage data) to be stated.

**Storage.** `scans/{scanId}.aiSummary`, always written once the stage runs, so the UI never guesses:

| `status` | When | Text fields |
| --- | --- | --- |
| `succeeded` | the reply validated | overview, keyPoints (refs → `/cleanup/{id}` or `/flags/{id}`), risk, cleanup, uncertainty, next steps |
| `failed` | provider error, timeout, malformed reply after retries | none; `reason` says why |
| `disabled` | the organization turned AI off | none; `reason` has the setup steps |
| `unavailable` | no `AI_PROVIDER_API_KEY` on the server | none; `reason` names the variable |
| `skipped` | no findings to summarise, or the token budget was spent | none; `reason` says which |

With provider, model, prompt version (`scan-summary-v1`), token usage and `basis` (findings in the scan vs findings sent). The scan page shows it in an "AI summary" card marked Advisory. A failure adds an `AI_SUMMARY_FAILED` warning (`AI_SUMMARY_SKIPPED` for a budget skip) but never degrades the scan on its own; findings and the CSV report are generated either way. Audit: `ai.scan_summary_generated` (status, model, counts, tokens, correlation id; no AI text).

## Consent for code excerpts

Sending excerpts of a private repository to the AI provider needs a recorded confirmation:

- `settings/ai.codeSharingConsent = { grantedBy, grantedAt }` is written **only** by `SettingsService`, from the acting admin, when they turn off "Don't send source code" **and** tick the confirmation (`acknowledgeCodeSharing`). It is never taken from input, and settings are server-write-only in the Firestore rules.
- Turning "Don't send source code" back on clears it; a later change needs a new confirmation. The audit entry records `codeSharingConsent: granted` / `revoked`.
- Code is sent only when `sendsCodeToAi(ai)` is true: `redactCode === false` and consent recorded. A settings document from before consent existed (`redactCode: false`, no consent) keeps code **withheld** until an admin confirms.
- What is sent once allowed: up to 1,500 characters of the flagged code per unused-code finding, and up to 5 single lines per flag. The repository summary never contains code.

## Secret redaction

Snippets are redacted when they are extracted (and stored), and **again** right before any request: `codeContextFor` and `buildScanSummaryContext` pass every string through `redactDeep` (`domain/security/redact.ts`), keeping the finding's own paths, symbols and flag keys. Masked: quoted values assigned to `api_key`/`secret`/`token`/`password`/…, `Bearer` tokens, opaque strings of 32+ characters, PEM private keys, URL passwords (`scheme://user:[REDACTED]@host`), and well-known shorter credentials (AWS key ids `AKIA…`/`ASIA…`, `sk-…`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, Slack `xox…`, Stripe live keys). Real `.env` files are never read by the scanner.

## Cost and size limits

| Limit | Default | Enforced |
| --- | --- | --- |
| Flags per scan | 50 (org setting `maxFlagsPerScan`) | highest score first; `AI_BUDGET_LIMIT` warning |
| Unused-code findings per scan | 100 (org setting `maxCodeFindingsPerScan`) | highest confidence first; `AI_CODE_BUDGET_LIMIT` |
| Batch size | 4 requests in parallel per resumable step | keeps a step inside the worker lease |
| Input size per request | `AI_MAX_INPUT_TOKENS` = 8000 (estimated at 4 characters per token) | checked before sending: an oversized request fails as `token_limit` without a call |
| Output per request | 700 tokens (summary: 1200) | `max_tokens` |
| Tokens per scan | `AI_MAX_TOKENS_PER_SCAN` = 250000 (input + output as reported by the provider) | checked before every batch and before the summary; then `AI_TOKEN_BUDGET` / `AI_SUMMARY_SKIPPED` |

The token budget counts what the provider reports (`usage`); a provider that reports nothing counts as 0, so the count limits above still apply. A batch already sent can overshoot the budget by at most one batch.

## Response

The model must return one JSON object, which `aiAnalysisResponseSchema` (Zod) validates:

```json
{
  "classification": "abandoned",
  "confidence": 0.92,
  "riskLevel": "medium",
  "reasoning": "…",
  "recommendedAction": "remove_flag_and_dead_code",
  "requiresManualReview": false,
  "potentialRisks": ["…"]
}
```

Validation rules:

- **Enums.** `classification`, `riskLevel` and `recommendedAction` must use the app's vocabulary. Case and spacing are normalised ("Possibly Stale" becomes `possibly_stale`), and common aliases are mapped (`remove_flag` becomes `remove_flag_and_dead_code`).
- **Confidence** must be a number from 0 to 1. Percentages such as `92`, strings and nulls are rejected.
- **Text limits.** `reasoning` is limited to 2,000 characters. `potentialRisks` holds at most 10 items of 300 characters each.
- **Unknown keys** are dropped. A reply like `createPullRequest: true` has no effect.
- **Extraction.** JSON wrapped in code fences or surrounded by prose is extracted before parsing.

## Failure handling

Every case below ends with the deterministic result being used:

| Failure                                   | Detection                                               | Retried?                                                   |
| ----------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| Missing API key                           | `provider.isConfigured()` is false                      | No. The stage reports `AI_UNAVAILABLE` and makes no calls. |
| Timeout                                   | per-attempt `AbortController` (`AI_REQUEST_TIMEOUT_MS`) | Yes                                                        |
| Rate limit (429)                          | `Retry-After` honoured, capped at 15 s                  | Yes                                                        |
| Provider failure (5xx, 408, 409, network) | HTTP status or fetch error                              | Yes                                                        |
| Auth failure (401/403)                    | HTTP status                                             | No                                                         |
| Invalid JSON or schema mismatch           | `extractJson` / Zod                                     | Yes (models are sometimes inconsistent)                    |
| Token limit, safety refusal               | error code or `finish_reason`                           | No                                                         |

- **Backoff.** Retries wait `1 s × 2^(attempt−1)`, with ±20 % jitter, capped at 15 s. A flag gets at most `AI_MAX_ATTEMPTS` attempts (default 3).
- **No exceptions.** `AiAnalysisService.analyze()` never throws. A failure returns `{ status: "failed" }`, and the analysis is stored with its error kind.
- **Clean errors.** Error messages never include provider response bodies or keys.

### Effect on the scan

- **Some flags fail.** The scan completes, with an `AI_PARTIAL_FAILURE` warning.
- **Every flag fails, or AI is unavailable.** The scan ends `partially_completed` with `AI_FAILED` or `AI_UNAVAILABLE`. Findings are still written from the deterministic analysis.
- **AI turned off.** An `AI_DISABLED` warning is recorded.
- **Batching.** The stage analyses 4 flags per step (`aiBatchSize`), all in parallel, so each step stays within the worker lease. Flags that already have a stored analysis (success or failure) are skipped, so retries and resumes never pay twice.
- **Cost guard.** At most `maxFlagsPerScan` flags (an organization setting, default 50, highest score first) are analysed per scan. The rest get an `AI_BUDGET_LIMIT` warning.
- **Scope.** Only flags that produce findings are analysed: Possibly Stale, Abandoned, Unused and High Risk.

## Storage

Each analysed flag's finding, and its scan working state, store an `aiAnalysis` record:

- **AI opinion:** `status`, `classification`, `confidence`, `riskLevel`, `reasoning`, `recommendedAction`, `requiresManualReview`, `potentialRisks`
- **Comparison:** `agreesWithDeterministic` and `advisories`, where every disagreement is recorded as a note
- **Failure:** `error` (`{ kind, message }`)
- **Metadata:** `provider`, `model`, `promptVersion`, `attempts`, `latencyMs`, `inputTokens`, `outputTokens`, `analyzedAt`

`aiSummary`, the plain-text reasoning with markup stripped, feeds the finding page's AI explanation. That section shows the agreement or disagreement, confidence, risks, advisories, model, provider and time, or the reason AI was unavailable.

One `ai.analysis_completed` audit entry per scan records the provider, model, prompt version, the succeeded, failed and skipped counts, and the correlation ID. It contains no prompts or replies.

## Safety guarantees

AI output can never:

- **Change deterministic results.** Classification, score, confidence, risk, reason codes, recommended action, `automaticCleanupSafe` and `requiresManualReview` are copied from the deterministic result. `toStoredAiResult` only reads it, and a test checks the snapshot is unchanged.
- **Approve, reject or triage findings.** Only a person can, through `FindingService`, which requires `cleanup.approve` or `findings.manage`.
- **Create branches, commits or pull requests, or modify source code.** The AI port has no access to the Git provider, and its output is stored as data only.
- **Bypass security rules.** AI runs inside the server worker. Findings are server-write-only, and AI data is just another field.
- **Trigger anything automatically.** An AI claim that a flag is "safe to remove" is recorded as an advisory when deterministic safety checks disagree.

## Configuration

| Variable (server-only)  | Default                     | Purpose                                                                |
| ----------------------- | --------------------------- | ---------------------------------------------------------------------- |
| `AI_PROVIDER_BASE_URL`  | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint: OpenAI, Google Gemini (below), vLLM, Ollama, OpenRouter, a gateway… |
| `AI_PROVIDER_API_KEY`   | none                        | Required to enable AI. The key for that endpoint.                      |
| `AI_PROVIDER_MODEL`     | `gpt-4o-mini`; `gemini-2.5-flash` with Gemini's base URL | Model name.                                |
| `AI_PROVIDER_REASONING_EFFORT` | not sent             | Optional `none` / `low` / `medium` / `high`, sent as `reasoning_effort`. |
| `AI_REQUEST_TIMEOUT_MS` | `20000`                     | Timeout for each attempt.                                              |
| `AI_MAX_ATTEMPTS`       | `3`                         | Attempts per flag.                                                     |
| `AI_MAX_INPUT_TOKENS`   | `8000`                      | Largest estimated request; larger ones fail without being sent.        |
| `AI_MAX_TOKENS_PER_SCAN`| `250000`                    | Tokens one scan may spend (input + output, as reported).               |

### Google Gemini

Gemini is used through Google's OpenAI-compatible endpoint. The same client handles it, with no extra SDK.

1. Create an API key in Google AI Studio. It starts with `AIza` (classic keys) or `AQ.` (Google's newer key format); both are recognised as Google keys.
2. In `.env.local` only (gitignored; never in `.env.example`, code or chat):

   ```
   AI_PROVIDER_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
   AI_PROVIDER_API_KEY=<your Gemini API key>
   AI_PROVIDER_MODEL=gemini-2.5-flash
   AI_PROVIDER_REASONING_EFFORT=none
   ```

   If `AI_PROVIDER_BASE_URL` is left empty and the key is a Google key, the Gemini endpoint and `gemini-2.5-flash` are used automatically, so a Gemini key is never sent to OpenAI. An explicit base URL always wins.
3. Restart the server, then run `npm run check:env`. It works offline and makes no request.

What differs from OpenAI, all handled in `lib/ai/openai-compatible-provider.ts` and `domain/ai/providers.ts`:

- **Thinking.** Gemini 2.5 models think by default, and thinking tokens count toward the reply's output budget (700 tokens per finding, 1,200 for the summary). Replies can then be cut off and fail as `token_limit`. `AI_PROVIDER_REASONING_EFFORT=none` turns thinking off for `gemini-2.5-flash`. Models that can't turn it off reject `none` with HTTP 400; use `low` there. `check:env` warns when it isn't set with Gemini.
- **Errors.** Gemini can wrap errors in an array (`[{ "error": { "code": 400, "status": "INVALID_ARGUMENT", … } }]`). Only the status identifier and the retry delay are read; messages are never stored or echoed.
  - An invalid key comes back as HTTP 400 `API_KEY_INVALID`, and is reported as "rejected the API key".
  - Per-minute limits and quota both come back as 429 `RESOURCE_EXHAUSTED`. They are retried within `AI_MAX_ATTEMPTS`, waiting the `RetryInfo.retryDelay` Google sends (capped at 15 s).
- **Stored provider id:** `gemini`, shown on findings and the scan summary.
- **Key guard.** A key that clearly belongs to the other provider is refused before any request: an `sk-…` key with Gemini's URL, or an `AIza…`/`AQ.…` key with OpenAI's. The same goes for the probe, and `check:env` marks it invalid. This stops one company's secret from being sent to another. Gateways and other endpoints aren't second-guessed.

AI output is advisory with Gemini exactly as with OpenAI: the safety guarantees above don't depend on the provider. A tested example: a Gemini reply recommending deletion of a review-only finding is stored as "investigate".

Admins enable AI per organization in Settings → AI explanations: `enabled`, `redactCode` (plus the code-sharing confirmation), `maxFlagsPerScan`, `maxCodeFindingsPerScan`.

The key is read only by `lib/ai`, which is marked `server-only`. A unit test fails if a client component imports `lib/ai` or the server env module. Never add a `NEXT_PUBLIC_` prefix to these variables.

### Checking the setup

AI explanations run only when **both** are true:

1. `AI_PROVIDER_API_KEY` is set on the server. The app does not read `OPENAI_API_KEY` or `GEMINI_API_KEY`.
2. An admin turned on Settings → AI explanations → "Explain findings with AI".

| What's missing                   | Scan warning                                                                        | Settings page                               |
| -------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------- |
| The organization setting         | `AI_DISABLED`, with both steps                                                      | the toggle is off                           |
| The key (setting on)             | `AI_UNAVAILABLE`, naming `AI_PROVIDER_API_KEY`                                      | "The server has no AI provider configured…" |
| A wrong model or base URL        | per-flag failure: "HTTP 404 … check AI_PROVIDER_MODEL and AI_PROVIDER_BASE_URL"     | —                                           |
| A key for the other provider     | per-flag failure: "… looks like an OpenAI key … the key was not sent" (no request)  | —                                           |
| An invalid key                   | per-flag failure: "The AI provider rejected the API key"                            | —                                           |
| A model that rejects the request | "HTTP 400 … check that AI_PROVIDER_MODEL is a chat model that supports JSON output" | —                                           |

`npm run check:env` reports the key's presence (never its value), the provider and defaults in use,
a key that belongs to the other provider, and a base URL with the wrong path for OpenAI (`/v1`) or
Gemini (`/v1beta/openai`). `npm run check:env -- --probe-ai` is
opt-in: it calls `GET {base}/models/{model}` once with the key, sending it only to the configured
provider, and reports the HTTP outcome.

Retrieving a model isn't a generation, so the probe doesn't use generation quota. A key without billing credit passes it, but every completion then fails with HTTP 429 `insufficient_quota`. The provider reports that as "The AI provider account has no remaining quota", without retries; the scan keeps deterministic findings and the CSV.

The request format is Chat Completions with `max_tokens`, `temperature: 0` and
`response_format: json_object`. Some newer OpenAI reasoning models reject `max_tokens` or a fixed
`temperature`. With such a model, AI calls fail with HTTP 400 and the deterministic findings are
kept. Use a chat model such as the default.

### Verifying a real provider

`AI_LIVE_ALLOW_CALLS=yes npm run verify:ai-live` (reads `.env.local`) runs the static answer-key fixture (`tests/fixtures/sample-repos/unused-code-static`, this project's own test code) through the production scan pipeline with the configured provider. The pipeline runs on an in-memory store, with the simulated GitHub API. It fails if any explanation or the summary didn't succeed, if a citation points at a finding that doesn't exist, or if a review-only finding got a deletion recommendation. It writes `<os temp>/scancodeflag-ai-live/report.json` (statuses, model, AI text, token counts; never the key). Without a key, or without `AI_LIVE_ALLOW_CALLS=yes`, it fails before sending anything. It is never part of `npm test`; unit and integration tests use a scripted provider.

## Limitations

- Flag analyses run during scans only (unused-code findings can be explained again on request from the finding page). The repository summary is generated once per scan; a rescan makes a new one.
- Token budgets count provider-reported usage; input-size checks use an estimate (4 characters per token), not the model's tokenizer.
- The summary sees at most 40 unused-code and 20 flag findings (fewer if the input limit requires it); the card says how many were left out.
- Citations are checked to exist, not to be relevant: a key point can still cite the wrong finding. The summary is advisory and labelled so.
- Token usage is stored for each analysis, but there is no cost dashboard.
