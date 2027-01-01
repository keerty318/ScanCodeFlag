# Scan pipeline

A scan runs in the background. It detects feature flags in a repository branch, joins them with imported usage data, scores each flag deterministically, and writes findings. Each step persists its progress to Firestore, and the `/scans` pages subscribe to those documents with Firestore listeners.

## Lifecycle

```
created → queued → fetching_repository → detecting_flags → loading_usage_logs
        → computing_metrics → ai_enrichment → generating_findings → completed
```

A scan can also end in one of three other terminal stages:

| Stage | When |
|---|---|
| `failed` | A critical stage failed with a non-retryable error, or it ran out of automatic retries. |
| `cancelled` | A user cancelled the scan. |
| `partially_completed` | Every stage ran, but a non-critical stage (`loading_usage_logs` or `ai_enrichment`) degraded. Findings are still written from the data that was available. |

The allowed transitions are defined in `SCAN_STAGE_TRANSITIONS` in [domain/models/scan.ts](../domain/models/scan.ts). Terminal stages have no outgoing transitions. Each stage maps to a coarse `status`: `pending`, `running`, `completed`, `partially_completed`, `failed` or `cancelled`.

### What each stage does

| Stage | Work | Progress |
|---|---|---|
| fetching_repository | Checks the repository is still active, opens the source and lists scannable files (`totalFiles`). | 3–8% |
| detecting_flags | Runs the detection engine in batches of `batchSize` files and saves a cursor after each batch. References go to `scans/{id}/flagStates/{flagId}`. | 8–60% |
| loading_usage_logs | Loads aggregates from completed usage imports. With no usage data it raises the `NO_USAGE_DATA` warning; flags are then *Unknown*, never *Unused* or *Abandoned*. | 60–68% |
| computing_metrics | Runs `buildFlagSignals` and `analyzeFlag` for each flag and stores a health snapshot. | 68–82% |
| ai_enrichment | If enabled, adds advisory text. If disabled, raises an `AI_DISABLED` warning. If unavailable, the stage degrades and deterministic results are kept. | 82–90% |
| generating_findings | Writes findings and updates the repository's `lastScanAt`, `flagCount` and `openFindingCount`. | 90–99% |

## Architecture

```
domain/scans/
  progress.ts   stage → progress band
  queue.ts      ScanJob schema, ScanQueue port, InMemoryScanQueue (tests)
  ports.ts      sources, usage, AI ports; pipeline config; StageError
  stages.ts     runStage(): one unit of work per call (batch or stage)
  worker.ts     ScanWorker.step(job): claim → run → commit; ScanRunner (step + enqueue next)
  artifacts.ts  per-flag working state (scans/{id}/flagStates, server-only)
  defaults.ts   Firestore usage loader, settings-based AI enricher
  logger.ts     structured JSON logs with redaction
domain/services/scan-service.ts   start / cancel / retry / recoverStaleScans (RBAC + audit)
lib/scans/                        runtime wiring: queue driver, GitHub sources, Cloud Tasks
app/api/internal/scans/worker     HTTP worker endpoint (Cloud Tasks target)
app/(app)/scans                   list + detail pages, Server Actions
```

Each queue message (`ScanJob`) is `{organizationId, scanId, stage, attempt, correlationId}`. The worker treats the scan document as the source of truth, so the message carries no other state.

### Claim, run, commit

`ScanWorker.step(job)`:

1. **Claim** (transaction). The worker skips the job if any of these is true:
   - the scan is missing or terminal
   - `job.stage` is not the scan's current stage
   - `job.attempt` is not the current attempt
   - another worker holds an unexpired lease

   If `cancelRequested` is set, the worker moves the scan to `cancelled` here. Otherwise it takes a lease of `leaseMs`.
2. **Run** one unit of work: one detection batch, or one whole stage for the other stages.
3. **Commit** (transaction). The commit happens only if this worker still holds the lease. It saves the checkpoint and progress, or advances the stage, and releases the lease. The runner then enqueues the next job.

### Idempotency

- **Start.** `startScan` accepts an `idempotencyKey`, and the scan ID is derived from that key. Repeating a request returns the existing scan. The start dialog creates one key each time it opens, so double-clicks create one scan.
- **One active scan per branch.** Starting a second scan while one is active on the same repository and branch returns a conflict.
- **Jobs.** Duplicate or late jobs are skipped by the stage, attempt and lease checks.
- **Re-runs.** Flag references are added with `arrayUnion`, and findings use deterministic IDs. Re-running a batch after a crash therefore produces the same result.
- **Cloud Tasks.** Task names are deterministic per enqueue, and a `409` from Cloud Tasks counts as success.

### Retries

- **Automatic.** A retryable error, such as the provider being unavailable or rate-limited, retries the same stage. The delay is `retryBaseMs × 2^(attempt-1)`, capped at 5 minutes, for up to `maxAttempts` attempts (default 3). Each attempt adds an entry to `errors`.
- **Manual.** The *Retry scan* button on a failed, cancelled or partially completed scan creates a new scan:
  - It links both ways: `retryOf` on the new scan and `retriedBy` on the original.
  - It uses the idempotency key `retry_<originalId>`, so a scan can be retried only once.
  - The original scan is never modified apart from that link.

### Cancellation

- A scan in `created` or `queued` is cancelled immediately.
- A running scan gets `cancelRequested`. The worker stops at its next claim, which comes after the current batch, so partial work is never committed as a finished scan.
- Only maintainers and admins can cancel. Both actions ask for confirmation.

### Resumability and recovery

The detection cursor and the per-flag state documents let a scan resume after the batch that last committed. If a job is lost, for example because the process died after a commit but before the enqueue, `recoverStaleScans(org)` re-enqueues the job. It covers every non-terminal scan with no live lease that has not been updated for `staleAfterMs` (5 minutes). Recovery runs automatically, as a best effort, whenever `/scans` loads, and duplicate jobs are harmless.

## Queue drivers

| `SCAN_QUEUE_DRIVER` | Behaviour | Use |
|---|---|---|
| `inline` (default) | Runs each step after the HTTP response using Next.js `after()`. Delays are capped at 30 seconds. | Local development and the emulator. Small deployments. |
| `cloud-tasks` | Creates one Google Cloud Task per step. Each task POSTs to `SCAN_WORKER_URL` with the `X-Scan-Worker-Secret` header. Delivery is durable and at-least-once, with rate limiting. | Production. |

Cloud Tasks configuration (server-only):

```
SCAN_QUEUE_DRIVER=cloud-tasks
CLOUD_TASKS_LOCATION=europe-west1
CLOUD_TASKS_QUEUE=scans
SCAN_WORKER_URL=https://<your-app>/api/internal/scans/worker
SCAN_WORKER_SECRET=<≥32 random chars, e.g. openssl rand -base64 48>
```

Create the queue:

```
gcloud tasks queues create scans --location=europe-west1 \
  --max-attempts=5 --min-backoff=10s --max-concurrent-dispatches=10
```

The application's service account needs the `roles/cloudtasks.enqueuer` role. The worker endpoint checks the secret in constant time. It answers `401` when the secret is wrong and `400` when the job fails schema validation.

## Observability

- **Correlation ID.** Every scan has a `correlationId` (`scn_…`). It appears in every structured log line, in audit metadata and on the scan detail page.
- **Structured logs.** Logs are JSON lines with `severity`, `message`, `correlationId`, `organizationId`, `scanId` and `stage`, in a format Cloud Logging understands. Keys that look like secrets, tokens or passwords are redacted.
- **Scan messages.** `warnings` and `errors`, at most 50 each, are kept on the scan document and shown in the UI.
- **Audit log.** The pipeline records `scan.requested`, `scan.retried`, `scan.cancelled`, `scan.completed` and `scan.failed`.

## Security

- Viewers can read scans. Starting, cancelling and retrying require `scans.run` (maintainer or admin). This is enforced in the service layer, in the UI and by the Firestore rules, which make scans server-write-only.
- `scans/{id}/flagStates` is server-only. Clients can neither read nor write it.
- The worker endpoint is not authenticated by user session; it relies on the shared secret. Keep `SCAN_WORKER_SECRET` server-side.

## Limitations

- The inline driver depends on the server instance staying alive. Lost steps are recovered only when someone opens `/scans`. Use Cloud Tasks in production.
- A running scan is cancelled at the next batch boundary, so it does not stop instantly.
- Usage data comes from completed imports only, the latest 50, over a window of up to 365 days.
- AI enrichment is wired in as a port, but no provider is connected yet, so the stage reports *disabled* or *unavailable*.
