# API reference

The application has no public REST API. Its server surface is:

1. **Next.js Server Actions**: every user-initiated mutation.
2. **Route handlers** under `app/api/`: the session, GitHub App install flow, CSV template and
   scan worker.
3. **Cloud Functions** in `functions/`: the health check and Auth triggers.

> **Design note.** CLAUDE.md lists callable Cloud Functions such as `startScan` and
> `createPullRequest`. They are implemented as Server Actions that call the same domain
> services (`domain/services`, `domain/*`). Server Actions run next to the UI, share the session
> cookie, and get the same guarantees: authentication, membership, role, Zod validation, audit
> and safe errors. That avoids a second deployment unit and duplicated authorization code.
> `tests/unit/security-static.test.ts` checks that every action goes through the wrapper.

## Server Actions

Every action is wrapped by `authenticatedAction` (`lib/server/action.ts`), which:

1. verifies the session cookie (revocation-checked) and resolves the actor
2. applies a per-user rate limit: `mutation` is 120 per minute, `expensive` is 30 per 10 minutes
3. records request context (request id, IP, user agent) for audit entries
4. runs the domain service, which validates input with Zod, re-reads the actor's membership and
   role in the transaction, enforces state transitions and writes the audit entry
5. returns a typed result and never throws to the client:

```ts
type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: AppErrorCode; message: string } };

type AppErrorCode =
  | "unauthenticated" | "permission-denied" | "not-found" | "invalid-argument"
  | "conflict" | "unavailable" | "rate-limited" | "internal";
```

Unexpected errors return `internal` with a short reference id. The details (and the same
reference) go only to the server logs.

| Area | Action | Min. role | Audit action |
| --- | --- | --- | --- |
| Onboarding | `createOrganizationAction` (expensive) | signed in | `organization.created` |
| | `acceptInvitationAction` | invitee (email must match) | `member.added` |
| Workspace | `selectOrganizationAction` | member | — (preference cookie) |
| Settings | `updateOrganizationAction` | admin | `organization.updated` |
| | `leaveOrganizationAction` | member (last admin cannot leave) | `member.removed` |
| Team | `inviteMemberAction` (expensive), `changeRoleAction`, `removeMemberAction`, `revokeInvitationAction` | admin | `member.*`, `invitation.*` |
| Repositories | `listAvailableRepositoriesAction` (expensive) | admin | read-only |
| | `connectRepositoryAction` (expensive), `disconnectRepositoryAction`, `refreshRepositoryAction` (expensive), `disconnectGitHubAction` | admin | `repository.*`, `integration.*` |
| Imports | `createUploadAction`, `processUploadAction` (expensive) | maintainer | `usage_import.*` |
| Scans | `startScanAction` (expensive), `cancelScanAction`, `retryScanAction` (expensive) | maintainer | `scan.*` |
| Findings | `findingActionAction` (review, ignore, snooze, reopen, approve/reject cleanup), `overrideClassificationAction` | maintainer | `finding.*` |
| | `addFindingCommentAction` | viewer | `comment.added` |
| Patches | `generatePatchAction` (expensive), `approvePatchAction`, `rejectPatchAction` | maintainer | `patch.*` |
| Pull requests | `createPullRequestAction` (expensive): needs `approve: true` **and** the typed flag key; `retryPullRequestAction`, `syncPullRequestAction` (expensive) | maintainer | `pull_request.*` |
| Code cleanup | `proposeCleanupAction` (expensive; read-only on GitHub), `acceptCleanupAction` (expensive; branch + commit + PR), `rejectCleanupAction`, `reopenCodeFindingAction`, `explainCodeFindingAction` (expensive) | maintainer | `cleanup.*`, `code_finding.*` |
| Reports | `GET /api/scans/{scanId}/report` (CSV of the scan's stored findings) | viewer | `report.downloaded` |

The exact audit action names are listed in `domain/models/audit-log.ts` (`AUDIT_ACTIONS`).

## Route handlers

| Route | Purpose | Authentication and guards |
| --- | --- | --- |
| `POST /api/auth/session` | Exchange a Firebase ID token for an httpOnly session cookie | same-origin check, Zod body (≤ 16 KB), recent sign-in required, App Check token when `APP_CHECK_ENFORCE=true`, `login` rate limit (10 per minute per IP). Audits `auth.login`. |
| `GET /api/auth/session` | Session status | cookie |
| `DELETE /api/auth/session` | Sign out (revokes refresh tokens, clears the cookie) | same-origin. Audits `auth.logout`. |
| `GET /api/imports/template` | Download the usage CSV template | public, static content |
| `GET /api/integrations/github/install` | Start the GitHub App installation | session plus `integrations.manage`. Issues a signed, user-bound `state`. |
| `GET /api/integrations/github/callback` | Finish the installation | session, `state` verified (HMAC, expiry, same user), GitHub OAuth check that the user can access the installation, installation claimed by one organization only. Audits `integration.connected`. |
| `POST /api/internal/scans/worker` | Cloud Tasks delivery of one scan step | `X-Scan-Worker-Secret` (constant-time compare), body ≤ 8 KB, Zod job schema. Returns 401, 413 or 400 on bad input; 500 only on a crash (for redelivery). |

Errors from route handlers are `{ "error": { "code", "message" } }` or a redirect with a short
error code. They never include stack traces.

## Cloud Functions (`functions/src`)

| Function | Trigger | Behaviour |
| --- | --- | --- |
| `health` | HTTPS `GET` | `{ status, version, time }`. Other methods get a 405. No data access. |
| `onUserCreated` | Auth user created (v1) | creates `users/{uid}`. Idempotent: ALREADY_EXISTS is ignored. |
| `onUserDeleted` | Auth user deleted (v1) | deletes `users/{uid}` |

## Real-time reads (browser)

The browser reads organization data directly from Firestore through
`repositories/org-collection-reader.ts`, for example live scan progress via `onSnapshot`. Those
reads are governed by the Security Rules (members only, viewer role or higher, audit logs and
invitations for admins only). The browser never writes organization data.
