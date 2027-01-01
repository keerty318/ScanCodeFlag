# Security

This document describes the controls enforced across Feature Flag Manager and records the Phase 14 security audit: every server entry point reviewed for authentication, authorization, validation, error handling and audit logging.

## Model

- **Tenancy:** organization-scoped data under `organizations/{orgId}/…`. Every read and write checks membership of that organization.
- **Roles:** viewer < maintainer < admin. Permissions are defined once in `domain/rbac/roles.ts`; the Firestore and Storage rules mirror the same hierarchy.
- **Defence in depth:** UI gating (`useCan`) is only a convenience. The real checks are:
  1. **Server Actions:** session verified, rate limited.
  2. **Domain services:** membership and role re-read from Firestore inside the transaction, input validated with Zod.
  3. **Security Rules:** deny by default; organization data is written only by the server.
- **Server-only credentials:** Admin SDK, GitHub App key, AI key and worker secret live only in server environment variables, read by modules marked `server-only`. The browser receives only the public Firebase config and the reCAPTCHA site key.

## Controls

### Authentication
- **Sessions:** Firebase Authentication (email/password, Google) exchanged for an `httpOnly`, `SameSite=Lax`, `Secure` session cookie (`/api/auth/session`).
  - A fresh ID token is required (recent sign-in).
  - Sign-out revokes refresh tokens on every device.
- **Server checks:** every Server Action and protected route verifies the session cookie with the Admin SDK (`checkRevoked`). The proxy redirect is only an early, optimistic check.
- **Sign-in endpoint:**
  - enforces same-origin (CSRF)
  - rate limited per client IP (10/min), with a 16 KB body limit
  - optional App Check enforcement
  - audits `auth.login` and `auth.logout`

### Authorization
- **Services:** every mutating domain method calls `authorize(members, org, actor, permission)` inside its transaction. A test matrix checks that each mutating operation refuses viewers (where the role matters), admins of other organizations and unknown users, and **writes nothing**.
- **Security Rules:**
  - Firestore: clients only **read** organization data (by role).
  - All writes go through Server Actions, so every change is validated and audited. That includes flags and comments, which clients could write directly before this phase.
  - The only client write is a user's own display name.
  - A fallback `match /{document=**}` denies everything else, including `rateLimits` and `githubInstallations`.
- **Storage Rules:**
  - Maintainers may only *create* usage uploads with a server-chosen name, CSV/JSON type and size of at most 10 MB.
  - Raw uploads can't be read back by any client (they may contain actor ids).
  - Patch artifacts are server-only, and everything else is denied.

### App Check
- **Browser:** App Check (reCAPTCHA Enterprise) starts when `NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY` is set, and the sign-in request sends `X-Firebase-AppCheck`.
- **Server:** with `APP_CHECK_ENFORCE=true`, the session endpoint rejects sign-ins without a valid token.
- **Console enforcement:** enable it for Firestore, Storage and Authentication in the Firebase console once metrics show that clients send tokens (see [firebase-setup.md](firebase-setup.md)).
- **Server Actions** don't carry App Check tokens; they are protected by the session cookie, rate limits and same-origin Server Action semantics.

### Input validation
- **Zod everywhere:** every service input is parsed with Zod (`parseInput`). URL search params use non-throwing schemas.
- **Ids:** document ids go through `assertSafeSegment` before becoming paths, which blocks path traversal.
- **Patch file selection:** only files that reference the flag can be selected.
- **Provider calls:** branch names are validated, and GitHub paths are encoded.

### Uploads
- **Name, type and size:** checked in the browser, then by the server (`importUsageFileAction` checks the size before reading; `UsageImportService.importFile` validates the name, type and size again). The Server Action body is capped at 11 MB.
- **Content:**
  - strict UTF-8, binary files rejected (NUL bytes)
  - at most 100,000 rows and 20,000 aggregate combinations
  - metadata limited to 30 keys / 2 KB
  - `__proto__`, `constructor` and `prototype` keys rejected
- **No file storage:** the file is processed in memory and never written anywhere. Storage rules deny all client writes to `imports/`.

### Rate limiting
Fixed-window counters live behind a `RateLimiter` port (`domain/security/rate-limit.ts`). The Firestore implementation is shared across instances and stores only hashed keys.

| Policy | Limit | Applied to |
|---|---|---|
| `login` | 10 / minute per IP | `POST /api/auth/session` |
| `mutation` | 120 / minute per user | every Server Action (default) |
| `expensive` | 30 / 10 minutes per user | scans, uploads, cleanup previews / acceptance / AI explanations, repository listing / connect / refresh, invitations, organization creation, patch generation, PR create / retry / sync |

If the limiter itself fails, it allows the request (fail open) and logs an error, so availability isn't tied to the counter store.

Configure a TTL so expired counters are deleted:

```
gcloud firestore fields ttls update expiresAt --collection-group=rateLimits --enable-ttl
```

### Error handling
- **Server Actions** return only `ServiceError` messages, which are written for users. Anything unexpected becomes `Something went wrong… (Reference <id>)`; the details go only to server logs under that reference.
- **Route handlers** return generic error bodies. The worker catches crashes and returns `{ "error": "internal" }`.
- **Error boundaries** show a digest, never `error.message` or a stack.
- **Logs:** structured logs redact token, secret, password, authorization and private-key fields. Provider and AI errors are mapped to safe messages without response bodies or keys.

### HTTP headers
Every response carries these headers (`next.config.ts`; `X-Powered-By` is removed):

- **`Content-Security-Policy`:** `frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`
- **`X-Frame-Options`:** `DENY`
- **`X-Content-Type-Options`:** `nosniff`
- **`Referrer-Policy`:** `strict-origin-when-cross-origin`
- **`Strict-Transport-Security`:** two years, including subdomains
- **`Permissions-Policy`:** camera, microphone, geolocation, payment and USB disabled
- **`Cross-Origin-Opener-Policy`:** `same-origin-allow-popups` (required for Google sign-in popups)

### Audit logging
`organizations/{org}/auditLogs/{id}` is append-only and server-written; only admins can read it. Every writer goes through `buildAuditDocument`.

| Field | Content |
|---|---|
| `organizationId` | the organization |
| `actorUserId` | user id, or `system:scan-worker` / `system:pr-sync` for background work |
| `actorEmail` | when known |
| `action` | from the closed list `AUDIT_ACTIONS` |
| `resourceType`, `resourceId` | the affected resource |
| `metadata` | flat values; secret-looking keys and values replaced with `[REDACTED]`; strings at most 500 characters |
| `timestamp` | server timestamp |
| `ipAddress` | client IP (left-most `X-Forwarded-For` entry, validated) |
| `userAgent` | sanitised, at most 300 characters |

IP address and user agent come from a per-request `AsyncLocalStorage` context that Server Actions and route handlers set, so audit entries written deep inside services include them. Background jobs record a system actor and no IP.

| Activity | Actions |
|---|---|
| login / logout | `auth.login`, `auth.logout` (one entry per organization the user belongs to) |
| organization creation | `organization.created`, `organization.updated` |
| member invitation | `invitation.created`, `invitation.revoked`, `member.added` |
| role changes | `member.role_changed`, `member.removed` |
| repository connection | `integration.connected/disconnected`, `repository.connected/updated/archived` |
| usage upload | `usage_import.created` |
| scan | `scan.requested`, `scan.cancelled`, `scan.retried`, `scan.completed`, `scan.failed` |
| finding changes | `finding.reviewed/ignored/snoozed/reopened/classification_changed/resolved`, `findings.bulk_updated`, `cleanup.approved/rejected` |
| flags and comments | `flag.updated`, `comment.added/updated/deleted` |
| AI analysis | `ai.analysis_completed` (counts and model; no prompts or replies) |
| patch generation | `patch.generated`, `patch.approved`, `patch.rejected` |
| PR creation | `pull_request.approved`, `pull_request.opened`, `pull_request.retried`, `pull_request.status_changed` |
| PR failure | `pull_request.failed` |
| settings changes | `settings.updated` |

## Audit of server entry points

Legend: ✅ in place. "Service" means the check happens in the domain service the action calls.

### Server Actions

Every action listed here goes through `authenticatedAction`, so each one has session authentication, the `mutation` rate limit (or `expensive` where marked) and safe error results. The table records the remaining checks.

| Action | Authorization | Validation | Audit |
|---|---|---|---|
| `selectOrganizationAction` | ✅ membership checked before setting cookie | ✅ | n/a (preference) |
| `createOrganizationAction` (expensive) | ✅ service | ✅ Zod | ✅ `organization.created` |
| `acceptInvitationAction` | ✅ service (invite token hash, email match) | ✅ | ✅ `member.added` |
| `updateOrganizationAction` / `leaveOrganizationAction` | ✅ admin / self | ✅ | ✅ |
| `inviteMemberAction` (expensive), `changeRoleAction`, `removeMemberAction`, `revokeInvitationAction` | ✅ admin; last-admin protection | ✅ | ✅ |
| `listAvailableRepositoriesAction` (expensive) | ✅ admin | ✅ | read-only |
| `connectRepositoryAction` (expensive), `disconnectRepositoryAction`, `refreshRepositoryAction` (expensive), `disconnectGitHubAction` | ✅ admin | ✅ | ✅ |
| `createUploadAction`, `processUploadAction` (both expensive) | ✅ maintainer | ✅ name, type, size, content | ✅ |
| `startScanAction` (expensive), `cancelScanAction`, `retryScanAction` (expensive) | ✅ maintainer | ✅ | ✅ |
| `proposeCleanupAction`, `acceptCleanupAction`, `explainCodeFindingAction` (expensive), `rejectCleanupAction`, `reopenCodeFindingAction` | ✅ maintainer (`patches.generate`, `pr.create` + `cleanup.approve`, `findings.manage`) | ✅ | ✅ `cleanup.*`, `code_finding.*` |
| `findingActionAction`, `overrideClassificationAction` | ✅ `findings.manage` / `cleanup.approve` | ✅ transitions and reasons | ✅ |
| `addFindingCommentAction` | ✅ member | ✅ | ✅ `comment.added` |
| `generatePatchAction` (expensive), `approvePatchAction`, `rejectPatchAction` | ✅ maintainer; approval gates | ✅ | ✅ |
| `createPullRequestAction` (expensive), `retryPullRequestAction` (expensive), `syncPullRequestAction` (expensive) | ✅ `pr.create`; explicit approval and integrity checks | ✅ | ✅ |

### Route handlers

| Route | Authentication | Authorization | Validation | Errors | Audit |
|---|---|---|---|---|---|
| `POST/GET/DELETE /api/auth/session` | ID token / session cookie; same-origin; App Check (optional) | n/a | ✅ Zod, 16 KB | ✅ generic | ✅ login / logout |
| `GET /api/imports/template` | public (static template, no data) | n/a | n/a | n/a | n/a |
| `GET /api/integrations/github/install` | ✅ session | ✅ `integrations.manage`; signed state | ✅ | ✅ redirect codes | via callback |
| `GET /api/integrations/github/callback` | ✅ session | ✅ state bound to user; GitHub OAuth access check; admin (service) | ✅ ids | ✅ codes only | ✅ `integration.connected` |
| `POST /api/internal/scans/worker` | ✅ shared secret (constant-time) | system | ✅ Zod, 8 KB | ✅ generic 500 | ✅ scan events |

### Cloud Functions

| Function | Notes |
|---|---|
| `health` (HTTP) | GET only; returns version and status, no data |
| `onUserCreated` / `onUserDeleted` (Auth triggers) | create and delete the user's own profile; idempotent |

## Security tests

| Suite | Covers |
|---|---|
| `tests/security/firestore.rules.test.ts` (emulator) | isolation for every collection, role-based reads, no client writes under organizations, admin-only audit reads, server-only top-level collections |
| `tests/security/storage.rules.test.ts` (emulator) | upload shape, type, size and no overwrite; no raw-upload reads; patch artifacts denied; path traversal and unknown paths denied |
| `tests/unit/security-core.test.ts` | action wrapper (auth, rate limit, generic errors with reference, fail-open limiter, request context), audit document fields and redaction, required audit coverage, IP / user-agent sanitising, rate limiters, path-segment validation, prototype-pollution rejection |
| `tests/unit/security-static.test.ts` | every Server Action uses the wrapper; costly actions use the expensive limit; every route's guard; server-only markers; no server imports or secrets in client code; allowed public env vars; no committed secrets; raw HTML only from the highlighter; error boundaries; `rel="noopener noreferrer"`; headers; rules invariants |
| `tests/unit/security-authorization.test.ts` | authorization matrix (viewer / outsider / stranger × every mutating operation, no writes), comment authorship, flag audit, cross-org id guessing |
| `tests/unit/security-session-route.test.ts` | login cookie flags, CSRF, per-IP rate limit, App Check enforcement, body validation and size, logout revocation and audit |

## Operational checklist

1. Set secrets only in server env (App Hosting secrets or Secret Manager): `FIREBASE_SERVICE_ACCOUNT` (or use workload identity), `GITHUB_APP_*`, `AI_PROVIDER_API_KEY`, `SCAN_WORKER_SECRET`.
2. Configure reCAPTCHA Enterprise, set `NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY`, then `APP_CHECK_ENFORCE=true` and console enforcement.
3. Deploy the rules (`firebase deploy --only firestore:rules,storage`) and indexes.
4. Enable the TTL on `rateLimits.expiresAt`.
5. Restrict the GitHub App to the repositories it needs. Contents and Pull requests write access is used only for approved cleanups.
6. Review the audit log (admins) and set up alerts on `pull_request.failed`, `scan.failed` and `Rate limit exceeded` logs.

## Known limitations and follow-ups

- **CSP:** `script-src` isn't nonce-based yet; the current CSP covers framing, base URI, form actions and plugins.
- **Proxy trust:** client IPs rely on the hosting proxy's `X-Forwarded-For`. Behind another proxy, adjust `clientIpFromHeaders`.
- **Login audit for new users:** a user's first sign-in isn't audited, because they have no organization yet. It is logged server-side instead.
- **Rate limits** are fixed-window and per instance of policy; a sliding window or token bucket can replace the port's implementation.
- **No GitHub webhook endpoint yet.** When added, it must verify `X-Hub-Signature-256`.
