# Architecture

Living document: update it whenever a phase changes the structure.

## Stack

| Concern | Choice |
| --- | --- |
| Web app | Next.js 16 (App Router, Turbopack), React 19, TypeScript (strict) |
| UI | Tailwind CSS v4, shadcn/ui (Radix, "nova" preset), lucide icons, next-themes, sonner |
| Auth / data | Firebase Authentication, Cloud Firestore (Cloud Storage optional: report cache only) |
| Backend | Cloud Functions for Firebase (v2, TypeScript, Node 24), Admin SDK |
| Validation | Zod v4 |
| Tests | Vitest (unit/integration), @firebase/rules-unit-testing (security), Playwright (e2e) |

## Layering

```
app/            Routes, layouts, error boundaries. Thin: compose components, call hooks.
  (app)/        Authenticated workspace: sidebar shell, loading skeleton, shell-preserving error.
  (auth)/       /login, /register in a centered card layout.
  onboarding/   First-run setup flow.
components/     Presentational + interactive UI. No Firebase or business logic.
  ui/           shadcn/ui primitives (generated; edit sparingly).
  layout/       App shell: AppSidebar, AppHeader (breadcrumbs), SiteHeader, Brand, ThemeToggle.
  shared/       Reusable page building blocks: PageHeader, EmptyState, PageSkeleton, FeaturePage.
  auth/         Auth-specific UI.
  providers/    Client-side context providers (theme, tooltips, toasts, analytics).
hooks/          React hooks that adapt services into AsyncState for components.
services/       Use-case orchestration (e.g. "run scan", "approve cleanup").
repositories/   Firestore/Storage access. The only layer that imports firebase/firestore.
domain/         Pure business rules (RBAC, flag lifecycle, staleness). No I/O.
types/          Shared TypeScript types (Result, AppError, AsyncState).
lib/            Infrastructure: env parsing, Firebase SDK singletons, utilities.
functions/      Cloud Functions (separate package, own tsconfig and tests).
firebase/       Security Rules and Firestore indexes.
tests/          unit/ integration/ security/ e2e/
docs/           Architecture and progress docs.
```

Dependency direction: `app → components/hooks → services → repositories → lib`;
everything may import `domain` and `types`; `domain` imports nothing with side effects.

## Routes and app shell

| Route | Group | Purpose |
| --- | --- | --- |
| `/` | public | Landing page |
| `/login`, `/register`, `/forgot-password` | `(auth)` | Email/password + Google sign-in, registration, password reset |
| `/onboarding` | standalone (auth required) | Create an organization or accept an invitation |
| `/dashboard`, `/repositories`, `/scans`, `/flags`, `/findings`, `/imports`, `/pull-requests`, `/evaluation`, `/audit-log`, `/settings`, `/settings/team` | `(app)` | Workspace sections (auth + membership required) |

- `lib/navigation.ts` is the single registry for workspace routes. It holds the title,
  description, icon and required permission for each one. The sidebar, the breadcrumbs and
  `FeaturePage` all read from it, so adding a section means one registry entry plus one page.
- `navGroupsForRole(role)` filters navigation by RBAC permission. The shell passes `null`
  until membership loading exists, which shows everything. Data access is still enforced by
  Security Rules, so hiding a menu item is a convenience, not a security boundary.
- The shell uses the shadcn `Sidebar`. On desktop it collapses to an icon rail, and the
  collapsed state persists in the `sidebar_state` cookie read by `app/(app)/layout.tsx`. Below
  768px it becomes an off-canvas sheet that closes after navigation.

## Configuration and secrets

- `lib/env/client.ts`: Zod-validated `NEXT_PUBLIC_*` values. The Firebase web config is
  public by design (it identifies the project). Access control comes from Security Rules
  and App Check. It still lives in `.env.local` rather than source so environments can differ.
- `lib/env/server.ts`: guarded by `server-only`, so importing it from client code fails the build.
  AI provider and GitHub credentials live here, and in Firebase Secret Manager for Functions.
- `.env.example` documents every variable. `.env*` files other than the example are git-ignored.

## Firebase integration

Full setup, data model, rules matrix and emulator guide: [firebase-setup.md](firebase-setup.md).

```
lib/firebase/
  client/     Browser SDK only ("use client").
    app.ts         Lazy singletons (getFirebaseApp/Auth/Db), App Check, emulators, Analytics.
    converters.ts  zodConverter(schema): validates every document read and attaches its id.
  server/     Admin SDK only (import "server-only").
    admin.ts       Admin app with credential resolution: emulator, then service account, then ADC.
    session.ts     Create, verify and revoke session cookies.
    audit.ts       stageAuditLog (in a transaction/batch) and writeAuditLog.
  shared/     No SDK imports.
    paths.ts       Firestore/Storage path builders with segment and file-name validation.
    storage-limits.ts  Upload size/type limits, mirrored by storage.rules.
lib/auth/
  session-policy.ts  Pure rules: cookie name, freshness window, same-origin, request schema.
  current-user.ts    getCurrentUser() for Server Components / Route Handlers (server-only).
domain/schemas/firestore.ts  Zod schemas for users, organizations, members, audit logs.
services/auth/     AuthService (email/password + Google), SessionClient, error mapping.
repositories/      UserProfileRepository, OrganizationRepository (typed client reads).
components/providers/auth-provider.tsx + hooks/use-auth.ts  Client auth state.
app/api/auth/session/route.ts  POST/GET/DELETE session endpoint.
lib/server/  workspace.ts (requireWorkspace/requireUser), action.ts (authenticatedAction),
             services.ts (composition root), active-org.ts (active-org cookie).
```

Services take their dependencies as factory arguments, e.g.
`createAuthService(getAuth, sessionClient)`, so tests inject fakes. That's the only reason
they're factories.

## Multi-tenancy and RBAC

- All tenant data lives under `organizations/{orgId}/…`.
- Membership: `organizations/{orgId}/members/{uid}` with `role ∈ viewer < maintainer < admin`.
  Roles are hierarchical:

  | Role | Adds permissions |
  | --- | --- |
  | Viewer | `dashboard.read`, `repositories.read`, `flags.read`, `findings.read`, `evaluation.read` |
  | Maintainer | `scans.run`, `findings.manage`, `imports.manage`, `cleanup.approve`, `pr.create` |
  | Admin | `org.manage`, `members.manage` (users and roles), `integrations.manage`, `audit.read` |

- Viewers can never approve cleanups or create PRs. This is enforced in three places:
  1. **Frontend:** `useCan()`, `<Can>`, role-filtered navigation, and `FeaturePage`'s server-side
     `AccessDenied`. This is UX only.
  2. **Server:** Server Actions call `OrganizationService`, which re-reads the caller's
     membership *inside the transaction* before every mutation.
  3. **Security Rules:** `hasRole(orgId, minimum)` in Firestore and Storage rules. Clients
     can't write members, invitations, organizations or audit logs at all.
- Every organization, membership and invitation change writes an audit entry in the same
  transaction.

## Authentication and onboarding flow

```
/register or /login --(Firebase Auth: email/password or Google)--> POST /api/auth/session
        |                                                          (httpOnly __session cookie)
        v
proxy.ts: protected path without a cookie -> /login?next=<path>   (optimistic check only)
        v
(app)/layout.tsx -> requireWorkspace():
    verify cookie (Admin SDK, revocation-checked) - invalid -> /login
    list memberships (collection group)          - none    -> /onboarding
    pick active org (ffm_active_org cookie, re-validated against memberships)
        v
/onboarding: create organization (creator becomes admin) or accept an invitation
```

- **Invitations:** an admin creates one with an email and a role and gets a one-time link
  `/onboarding?invite=<orgId>.<token>`. The token has 256 bits of entropy, and only its
  SHA-256 is stored, as the document id. Acceptance requires a pending, unexpired invitation
  (7 days) and a matching signed-in email. The membership create, the invitation update and the
  audit entry commit in one transaction. There's no email delivery yet: the admin copies the link.
- **Guards:** an organization always keeps at least one admin. Users can belong to at most 20
  organizations.
- **Domain/infra split:** `domain/organizations/organization-service.ts` holds all rules
  against the `OrgStore` interface. `lib/firebase/server/org-store.ts` implements it with the
  Admin SDK, and `tests/support/memory-org-store.ts` implements it for tests, enforcing
  Firestore's reads-before-writes and atomic commit semantics.

## Data model (Phase 4)

All tenant data lives under `organizations/{organizationId}`, and every organization-owned
document stores `organizationId`.

| Collection | Model (`domain/models`) | Written by | Key fields |
| --- | --- | --- | --- |
| `members/{uid}` | `membershipSchema` | server | role, invitedBy, joinedAt |
| `invitations/{sha256}` | `invitationSchema` | server | email, role, status, expiresAt |
| `repositories/{repositoryId}` | `repositorySchema` | server (admin) | provider, fullName, defaultBranch, trackedBranches, status |
| `scans/{scanId}` | `scanSchema` | server | repositoryId, branch, status (state machine), stats |
| `flags/{flagId}` | `featureFlagSchema` | server + maintainer curation | key, classification, status, risk, score, repositoryIds[], branches[], environments[], lastUsageDate |
| `findings/{findingId}` | `findingSchema` | server only (triage via audited FindingService) | flagId, repositoryId, branch, environment, type, classification, risk, score, status |
| `usageImports/{importId}` | `usageImportSchema` | maintainer (create) + server | source, storagePath, status |
| `pullRequests/{pr-<patchId>}` | `pullRequestSchema` | server | patchId, findingId, status (creating/open/merged/closed/failed), headCommitSha, externalNumber/Url, approvedBy |
| `comments/{commentId}` | `commentSchema` | members (authors) | targetType, targetId, body |
| `settings/{general,scanning,ai}` | `SETTINGS_SCHEMAS` | server (admin) | thresholds, globs, AI toggle (never secrets) |
| `auditLogs/{logId}` | `auditLogSchema` | server (append-only) | action, actorUid, target, metadata |

**Deterministic ids** (`domain/data/ids.ts`): repositories (`provider/owner/name`), flags (key)
and findings (type + flag + repository + branch) use ids derived from their natural keys. Re-running
analysis updates documents instead of duplicating them, and `create()` enforces uniqueness.

**State machines** (`TransitionMap` in each model): scans, findings, usage imports and pull
requests. A PR can reach `opened` only from `approved`, and approval is an explicit maintainer
action. With `settings.general.requireDistinctApprover`, the approver must also differ from the
requester.

### Data access layers

```
domain/models/          Zod read schemas, input schemas, enums, transitions (SDK-agnostic)
domain/data/store.ts    DataStore interface: get/query/count, transactions, batches,
                        FieldOps (serverTimestamp, increment, arrayUnion, arrayRemove)
domain/data/collections.ts   collection registry + organization-scoped refs
domain/data/query-shapes.ts  catalog of every query shape → firestore.indexes.json
domain/data/repositories/    typed repository classes per collection (+ settings, audit)
domain/services/        RepositoryService, ScanService, FlagService, FindingService,
                        UsageImportService, PullRequestService, CommentService, SettingsService
lib/firebase/server/admin-data-store.ts   DataStore on the Admin SDK (production)
tests/support/memory-data-store.ts        DataStore in memory (tests; enforces Firestore semantics)
repositories/org-collection-reader.ts     browser-side typed reads/live queries (rules apply)
```

- **Transactions** for single-entity mutations: each re-reads the actor's membership, validates
  the transition and stages the audit entry together.
- **Batched writes** (`writeInBatches`, at most 500 per batch) for analysis output (flag
  observations, finding drafts) and bulk triage. They're idempotent thanks to deterministic ids.
- **Server timestamps** on every `createdAt` and `updatedAt`, via `serverTimestamp()`.
- **Indexes are generated, not hand-written.** `QUERY_SHAPES` lists every supported
  filter/sort combination. `npm run indexes:generate` writes the composite indexes (104 at the time of writing), and
  repositories reject any query that isn't in the catalog (`UnsupportedQueryError`). A unit test
  fails if the committed index file drifts from the catalog.

## Git provider integration (Phase 5)

Details and setup: [github-setup.md](github-setup.md).

```
domain/integrations/repository-provider.ts  RepositoryProvider interface, ProviderConnection union
                                            (github | gitlab | bitbucket), provider-agnostic errors
domain/integrations/integration-service.ts  install linking, repository connect/refresh/disconnect,
                                            branch listing, provider error → ServiceError mapping
domain/integrations/language-detection.ts   extension-based detection + share helpers
lib/integrations/github/  (server-only)
  config.ts        env → GitHubAppConfig (private key parsed once)
  app-auth.ts      App JWT (RS256) + in-memory installation token cache with refresh
  api-client.ts    fetch client: 401 refresh-retry, rate limits, 5xx backoff, pagination
  github-provider.ts  GitHubRepositoryProvider
  install-flow.ts  signed state, install URL, OAuth-code installer verification
lib/integrations/registry.ts   getRepositoryProvider(id)
app/api/integrations/github/{install,callback}/route.ts
app/(app)/repositories/        list + [repositoryId] detail, Server Actions
```

Data: `organizations/{id}/integrations/github` (installation metadata only), the top-level
`githubInstallations/{installationId}` claim (server-only), and repository documents gained
`languages` (bytes per language).

## Usage-log ingestion (Phase 6)

Details: [usage-imports.md](usage-imports.md).

```
domain/usage/usage-row.ts    column list + Zod row schema (coercions, per-field messages)
domain/usage/csv.ts          RFC 4180 parser with row numbers; formula-safe CSV writer
domain/usage/parse-file.ts   file checks (type, size, UTF-8, binary, columns, row cap) → RawRecords
domain/usage/validate.ts     row validation → valid rows + row-level errors
domain/usage/aggregate.ts    per (flag, environment, repository) totals; unique actors counted only
domain/usage/sources.ts      UsageApiAdapter interface for future API ingestion
domain/data/file-store.ts    FileStore interface for the optional report cache (Admin Storage impl in lib/firebase/server)
domain/services/usage-import-service.ts   createUpload → (browser upload) → processUpload
app/(app)/imports/           page + Server Actions;  app/api/imports/template  CSV template
```

## Flag detection engine (Phase 7)

Details: [detection.md](detection.md).

```
domain/detection/types.ts              Detection, ScanReport, FeatureFlagDetector, PreparedFile
domain/detection/languages/lexer.ts    comment/string masking with stable offsets
domain/detection/languages/adapters.ts JS/TS/Python/Java/Go adapters: lexing + function/class scopes
domain/detection/conditional.ts        if/else-if/ternary/logical/… classification, negation, else
domain/detection/detectors/            Generic, LaunchDarkly, Unleash, Firebase RC, ConfigCat, Split,
                                       env vars, boolean config, custom patterns (validated)
domain/detection/engine.ts             DetectionEngine: scanFile / scanRepository, dedupe, references
domain/detection/sources.ts            RepositorySource: in-memory, Git provider (RepositoryProvider)
domain/detection/from-settings.ts      engine from organization scanning settings
lib/detection/                         local directory source, CLI parsing/formatting
scripts/scan-cli.mts                   npm run scan -- <dir>
tests/fixtures/sample-repos/           JS, TS, Python, Java, Go and false-positive sample repositories
```

## Flag health analysis (Phase 8)

Details: [health-analysis.md](health-analysis.md).

```
domain/analysis/types.ts         FlagSignals, HealthResult, ComponentScore, EvidenceItem
domain/analysis/config.ts        org settings (settings/analysis) → validated, normalised config
domain/analysis/components.ts    age, inactivity, permanentState, lowUsage, codeComplexity, repositoryActivity
domain/analysis/analyze.ts       analyzeFlag(): score, confidence, ordered rules, risk, safety gates (frozen result)
domain/analysis/reasons.ts       stable reason codes + safety blockers with messages
domain/analysis/signals.ts       buildFlagSignals() from flags, detections, aggregates; fallback extraction
domain/analysis/to-finding.ts    HealthResult → FindingDraft (health fields persisted on findings)
domain/analysis/ai-enrichment.ts AI may add a summary/advisories only; deterministic fields untouched
```

## Scan pipeline (Phase 9)

Details: [scans.md](scans.md).

```
domain/scans/worker.ts           ScanWorker.step(job): lease-guarded claim → runStage → commit; retries/backoff
domain/scans/stages.ts           one unit of work per stage (detection is batched with a cursor checkpoint)
domain/scans/queue.ts            ScanJob + ScanQueue port (in-memory driver for tests)
domain/services/scan-service.ts  start (idempotent) / cancel / retry (linked new scan) / recoverStaleScans
lib/scans/                       inline after() driver, Cloud Tasks driver, GitHub source factory
app/api/internal/scans/worker    secret-protected worker endpoint for Cloud Tasks
hooks/use-live-scans.ts          Firestore onSnapshot listeners for /scans and /scans/[scanId]
```

## Dashboard, flags and findings (Phase 10)

Details: [dashboard.md](dashboard.md).

```
domain/dashboard/filters.ts           URL filter schema, filtering, sorting, pagination, facets (pure)
domain/dashboard/metrics.ts           dashboard metrics and the daily classification trend (pure)
domain/dashboard/finding-insights.ts  potential impact and the evidence timeline (pure)
domain/services/finding-service.ts    act() / overrideClassification() / bulkTriage(), each audited
lib/dashboard/queries.ts              server loaders (capped listAll, then in-memory queries)
lib/dashboard/views.ts                serializable FlagRow / FindingRow / FindingDetailView
lib/highlight.ts                      server-only Shiki highlighting
app/(app)/findings/actions.ts         triage and comment Server Actions
```

## AI analysis (Phase 11)

Details: [ai.md](ai.md). An advisory, provider-agnostic layer running in the scan's `ai_enrichment` stage:

```
domain/ai/types.ts       AIProvider port, minimal AiFlagContext, Zod response schema, AiError, AiOutcome
domain/ai/context.ts     builds the redacted context (flag, ≤5 snippets, usage, activity, deterministic signals)
domain/ai/service.ts     timeout, retries with jittered exponential backoff, JSON extraction and validation; never throws
domain/ai/enrichment.ts  outcome → stored aiAnalysis + advisories; deterministic fields read-only
lib/ai/                  OpenAICompatibleProvider and createAiService() (server-only)
```

## Cleanup patches (Phase 12)

Details: [patches.md](patches.md).

```
domain/patches/rules.ts        TransformationRule: if/else, else-if, early return, ternary, `flag && x`, JSX
domain/patches/generator.ts    PatchGenerator: fixpoint passes per file, all-or-nothing, unused-import removal
domain/patches/validation.ts   PatchValidationService: syntax, flag removed, no new identifiers, only removals
domain/patches/diff.ts         DiffService: unified diffs + parser for the UI
domain/patches/safety.ts       patch-level gates (usage, environments, confidence, flag type, risk)
domain/services/patch-service.ts  generate → store (Firestore: diff, hashes, change-set fingerprint) → approve/reject (change set rebuilt from the pinned commit)
```

## Cleanup pull requests (Phase 13)

Details: [pull-requests.md](pull-requests.md).

```
domain/pull-requests/body.ts           title, Markdown body (escaped), branch name, commit message
domain/services/pull-request-service.ts create (explicit approval + verified patch) → branch → commit → PR; retry; sync; syncStale
lib/integrations/git-gateway.ts        GitHub installation + provider for a repository (server-only)
app/(app)/pull-requests                list, status tabs, retry/sync Server Actions
```

## Real repository data only (demo mode removed)

Every repository, scan, flag and finding comes from a GitHub App installation the organization authorized; there is no sample data. Records left by the removed demo mode (provider `demo`, `demo` usage imports) are kept in Firestore but excluded from every view, never scanned and never used in analysis (`domain/legacy/demo-records.ts`).

## Unused-code cleanup

Details: [code-cleanup.md](code-cleanup.md). Static analysis of JavaScript/TypeScript during scans (per-file summaries while files are read, a cross-file pass at the end), graded evidence, previews built from the scanned commit, and acceptance through the shared pull-request workflow (branch from the pinned commit, never a push to the base branch).

```
domain/code-analysis/          summary.ts, cross-file.ts, edits.ts, kinds.ts
domain/scans/code-findings.ts  pipeline hooks
domain/services/code-cleanup-service.ts  propose / accept / reject
```

## Evaluation

Details: [evaluation.md](evaluation.md). Review-based accuracy on real findings (the team's decisions are the labels) and scan durations:

```
domain/evaluation/metrics.ts     binary metrics, confusion matrix, duration stats (null for undefined ratios)
domain/evaluation/evaluation.ts  evaluateReviews + EvaluationService.evaluate; evaluatePredictions (test benchmark)
```

## Cloud Functions

`functions/` is an independent npm package (`firebase-functions` v7, `firebase-admin` v14).
Pure logic lives in `src/lib/` (e.g. `user-profile.ts`, `health.ts`) and is unit-tested.
Triggers in `src/triggers/` stay thin. `onUserCreated`/`onUserDeleted` (v1 auth triggers, since v2
only offers blocking functions that need Identity Platform) maintain `users/{uid}`.
`src/lib/audit.ts` stages audit entries for later org/membership callables.

## Error handling

- `app/error.tsx` handles route-segment errors and uses Next 16 `retry()`. `app/global-error.tsx`
  handles root-layout failures. `app/not-found.tsx` handles 404s.
- Services return `Result<T, AppError>` rather than throwing across layers.
