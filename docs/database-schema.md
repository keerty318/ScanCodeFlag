# Database schema

Cloud Firestore (Native mode). Cloud Storage is optional (report cache only, `REPORT_STORAGE=firebase`). The Zod schemas in `domain/models/` are the
source of truth. Every read goes through them, so a malformed document fails loudly instead of
reaching the UI. This page summarises them. For how documents are written (transactions,
batches, deterministic ids), see [architecture.md](architecture.md#data-model-phase-4).

Conventions:

- **Tenant isolation.** All tenant data lives under `organizations/{organizationId}`. Every
  organization-owned document stores `organizationId`, `createdAt` and `updatedAt`. The audit log
  uses `timestamp`, and `members` uses `joinedAt`.
- **Server timestamps.** Timestamps are always written with `serverTimestamp()` and read back as
  `Date`.
- **Path segments.** Ids that become path segments are validated (`[A-Za-z0-9_-]{1,128}`) by
  `assertSafeSegment`.
- **Writers.** Clients write nothing under `organizations/`. Every write comes from the server
  (Server Actions or the scan worker), which re-checks the actor's role and writes an audit entry.

## Firestore

### Top level

| Path | Written by | Fields |
| --- | --- | --- |
| `users/{uid}` | `onUserCreated` Cloud Function / server | uid, email, displayName, photoURL, createdAt, updatedAt |
| `organizations/{orgId}` | server | name, slug, createdBy, createdAt, updatedAt |
| `githubInstallations/{installationId}` | server only (no client access) | claim linking a GitHub App installation to exactly one organization |
| `rateLimits/{hash}` | server only (no client access) | hashed key, counter, `expiresAt` (enable a TTL policy, see [security.md](security.md#rate-limiting)) |

### Organization subcollections (`organizations/{orgId}/…`)

| Collection | Client read | Key fields |
| --- | --- | --- |
| `members/{uid}` | members | uid, role (`viewer` / `maintainer` / `admin`), email, displayName, joinedAt, invitedBy |
| `invitations/{sha256(token)}` | admins | email, role, status, createdBy, expiresAt, acceptedBy |
| `repositories/{repositoryId}` | viewers | provider (`github`; `demo` only on legacy records of the removed demo mode, which are hidden), owner, name, fullName, externalId, defaultBranch, trackedBranches, status, languages, lastScanId/At, flagCount, openFindingCount |
| `scans/{scanId}` | viewers | repositoryId, branch, commitSha, trigger, requestedBy, correlationId, currentStage, status, progress, totalFiles, filesScanned, flagsDetected, findingsGenerated, warnings[], errors[], startedAt, completedAt, durationMs, attempt/maxAttempts, retryOf, degradedStages, summary, cancelRequested, lease, checkpoint, coverage (discovered/eligible/analyzed/skipped/failed, byReason, byLanguage, listingTruncated, complete), codeAnalysis (modules, analysed, findings, actionable, byKind, byLanguage, limitations), report (Storage path, sha256, rows, bytes, version, scanStatus, generatedAt), aiSummary (repository-level AI summary: status `succeeded`/`failed`/`disabled`/`unavailable`/`skipped`, reason, overview, keyPoints[] with refs to real code-finding / flag ids, riskSummary, cleanupSummary, uncertainty, nextSteps[], basis, droppedReferences, provider, model, promptVersion, tokens, generatedAt; see [ai.md](ai.md)) |
| `scans/{scanId}/flagStates/{flagId}` | none (server only) | per-flag analysis state used to resume scans |
| `scans/{scanId}/codeFiles/{id}`, `codePaths/{chunk}` | none (server only) | unused-code analysis working data: per-file summaries (no contents) and code-relevant paths |
| `scans/{scanId}/fileCoverage/{chunk}` | none (server only) | what the scan did with every listed file: path, language, status (`analyzed`/`skipped`/`failed`), reason; read by the server for the scan page |
| `codeFindings/{codeFindingId}` | viewers | repositoryId, branch, scanId, commitSha, kind, filePath, symbol, startLine/endLine, evidence (`strong`/`moderate`/`weak`), confidence, actionable, proposedAction, reviewOnlyReason, reasons[], risks[], related[], snippet (redacted), status (`open`/`accepted`/`rejected`/`resolved`), rejectionReason, resolution (`merged`/`not_detected`), aiSummary (incl. inputTokens/outputTokens), rule, language, usageStatus, isReferenced (`true`/`false`/`unknown`), deletionRisk, limitations[], symbolKind, checked[]. See [code-cleanup.md](code-cleanup.md) |
| `flags/{flagId}` | viewers | key, name, classification, status, risk, score, confidence, repositoryIds[], branches[], environments[], languages[], detectionMethods[], referenceCount, evaluationCount, firstSeenAt, lastSeenAt, lastUsageDate, owner, tags |
| `findings/{findingId}` | viewers | flagId, flagKey, repositoryId, branch, environment, scanId, classification, status, score, confidence, risk, reasonCodes[], recommendedAction, requiresManualReview, automaticCleanupSafe, explanation, scoreBreakdown, evidence / evidenceItems, sourceReferences[], usageSummary, safetyBlockers, permanentState, aiAnalysis, classificationOverride, cleanupDecision, snoozedUntil, statusChangedBy/At, statusReason |
| `findings/…` (status) | — | `open`, `reviewed`, `ignored`, `snoozed`, `approved`, `rejected`, `resolved` (state machine in `domain/models/finding.ts`) |
| `usageImports/{importId}` | viewers | format (`csv` / `json`), fileName (display only), storagePath, contentType, sizeBytes, status (`pending` / `processing` / `completed` / `failed`), totalRows, validRows, invalidRows, errors[] (row-level), uploadedBy |
| `usageImports/{importId}/aggregates/{id}` | viewers | flagKey, environment, repositoryId, evaluations, enabledEvaluations, disabledEvaluations, uniqueActors, firstSeenAt, lastSeenAt |
| `patches/{patchId}` | viewers | kind (`flag` / `code`), codeFindingIds, title, deletions[] (exact lines), findingId, flagKey (null for code), status (incl. `stale`), repositoryId, branch, status, keptValue, blockers[], candidateFiles, approvedFiles, files[], summary, validation, diff (unified), artifact (Storage path and SHA-256), engineVersion, generatedBy, approvedBy/At, rejectedBy/At |
| `pullRequests/{pr-<patchId>}` | viewers | kind (`flag` / `code`), codeFindingIds, checks (CI results GitHub reported), findingId, patchId, flagKey (null for code), title, description, baseBranch, headBranch, headCommitSha, filesChanged, status (`creating` / `open` / `merged` / `closed` / `failed`), requestedBy, approvedBy/At, externalNumber, externalUrl, attempts, lastSyncedAt, scanId, committedFiles (path, status, additions, deletions from GitHub compare), linesAdded, linesDeleted, mergeStartedAt (merge lock), mergedBy, mergeMethod, mergeReadiness (ready, blockers, checkedAt), mergedAt, mergeCommitSha |
| `comments/{commentId}` | viewers | targetType, targetId, authorUid, authorName, body, editedAt |
| `integrations/{provider}` | viewers | installationId, accountLogin, accountType, repositorySelection, status, connectedBy (never tokens) |
| `githubConnections/{uid}` | the member themselves, admins | uid, githubUserId, githubLogin, installationId, status (`connected`/`disconnected`/`revoked`), lastVerifiedAt, endedAt. A member's own GitHub account as verified by GitHub; identity only, never tokens; written only by the server |
| `settings/{section}` | viewers | `general`, `scanning`, `ai`, `analysis`, `cleanup` (see below) |
| `auditLogs/{logId}` | admins | actorUserId, actorEmail, action, resourceType, resourceId, metadata (secrets redacted), timestamp, ipAddress, userAgent |

The finding and flag ids are deterministic, so rescans update documents instead of duplicating
them:

- flags: normalized key
- findings: type + flag + repository + branch
- repositories: provider/owner/name
- pull requests: `pr-<patchId>`, which makes PR creation idempotent

### Settings sections

| Section | Fields | Default behaviour |
| --- | --- | --- |
| `general` | staleAfterDays, environments, requireDistinctApprover | missing documents resolve to `DEFAULT_SETTINGS` |
| `scanning` | includeGlobs, excludeGlobs, sdkFunctionNames (custom detection patterns), defaultBranchOnly, protectedBranches | |
| `analysis` | weights (configurable scoring weights), thresholds (possiblyStaleScore, abandonedScore, abandonedAfterDays, maxAgeDays, permanentStateRatio, minEvaluations, minConfidence, …) | |
| `ai` | enabled, model, redactCode, codeSharingConsent (`{ grantedBy, grantedAt }`, set only by the server from the acting admin), maxFlagsPerScan, maxCodeFindingsPerScan | AI also needs a server-side API key. Code excerpts are sent only when redactCode is off **and** codeSharingConsent is recorded |
| `cleanup` | minUsageWindowDays, publicApiPaths, maxFilesPerPatch, merge policy: requirePassingChecks (true), requiredCheckNames ([]), allowMergeWithoutChecks (true) | |

Settings are validated, normalised and audited by `SettingsService`. There is no settings
editor UI yet (see [production-readiness.md](production-readiness.md#12-known-limitations)).

### Indexes

`firebase/firestore.indexes.json` is **generated**:

- `domain/data/query-shapes.ts` lists every supported filter and sort combination.
- `npm run indexes:generate` writes the file.
- Repositories reject any query that isn't in the catalog.
- A unit test fails when the committed file drifts from the catalog.

Deploy the file with `npm run deploy:rules`.

## Cloud Storage (optional)

Nothing requires a bucket: usage logs are processed in memory (`usageImports.storagePath` is `null`), cleanup change sets are rebuilt from the analysed commit (`patches.artifact` holds only a fingerprint, `path: ""`), and CSV reports are generated on download.

| Path | Client access | Content |
| --- | --- | --- |
| `organizations/{orgId}/imports/…` | none | not used any more (older imports may name a path that no longer exists) |
| `organizations/{orgId}/patches/{patchId}…` | none | not used any more (artifacts from before the change; never read) |
| `organizations/{orgId}/reports/scan-{scanId}.csv` | viewers read, server writes | only with `REPORT_STORAGE=firebase`: cached CSV report (hash on `scan.report`) |
| `users/{uid}/avatar` | owner writes (≤ 2 MB, png/jpeg/webp) | profile picture |
| everything else | denied | |
