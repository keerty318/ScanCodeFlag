# Firebase setup

This project uses Firebase Authentication and Cloud Firestore, and runs on the free **Spark** plan: no feature needs Cloud Storage. Cloud Storage (an optional report cache) and Cloud Functions are optional.
The default project is `scancodebase` (see `.firebaserc`).

## 1. Code layout: client, server and Functions

| Layer              | Location                                                          | Runs in        | Credentials                                                        |
| ------------------ | ----------------------------------------------------------------- | -------------- | ------------------------------------------------------------------ |
| Client SDK         | `lib/firebase/client/*`, `services/*`, `repositories/*`           | Browser        | Public web config only. Every request is checked by Security Rules |
| Server (Admin SDK) | `lib/firebase/server/*`, `lib/auth/current-user.ts`, `app/api/**` | Next.js server | Service account or ADC. Bypasses rules, so code must authorize     |
| Cloud Functions    | `functions/src/*` (separate npm package)                          | Google Cloud   | Runtime service account (automatic)                                |
| Shared             | `lib/firebase/shared/*`, `domain/schemas/*`                       | Anywhere       | None. Paths, limits and Zod schemas only                           |

Guard rails:

- Every server module starts with `import "server-only"`. Importing one from a Client
  Component fails the build.
- Admin credentials are read only from server env (`lib/env/server.ts`) and never use a
  `NEXT_PUBLIC_` prefix.
- Cloud Functions never use key files. They rely on the runtime service account.

## 2. Console setup (one-time)

1. **Web app config.** Go to Project settings → General → Your apps and copy the web config into
   `.env.local` (template: `.env.example`).
2. **Authentication.** Go to Build → Authentication → Sign-in method and enable:
   - **Email/Password**
   - **Google**: set the public-facing name and support email.
     Under **Settings → Authorized domains**, add every domain that serves the app, including
     production. `localhost` is allowed by default.
3. **Firestore.** Go to Build → Firestore Database and create it in **production mode**. The
   deployed rules control all access.
4. **Storage (optional).** Not needed. Usage logs are processed in memory, cleanup changes are rebuilt from the analysed commit, and CSV reports are generated on download. Only to cache generated reports, set `REPORT_STORAGE=firebase` and create the default bucket in Build → Storage; new default buckets need the Blaze plan.
5. **Functions.** Cloud Functions require the **Blaze** (pay-as-you-go) plan.
6. **Admin credentials for the Next.js server.**
   - _Local dev:_ go to Project settings → Service accounts → Generate new private key. Put the
     JSON (raw or base64) in `FIREBASE_SERVICE_ACCOUNT_KEY` in `.env.local`, and never commit
     the file. Alternatively, run `gcloud auth application-default login` and leave the
     variable empty.
   - _Firebase App Hosting / Cloud Run:_ leave it empty. Application Default Credentials are used.
     Grant the runtime service account the **Firebase Authentication Admin** and **Cloud
     Datastore User** roles.
   - _Other hosts (e.g. Vercel):_ store the base64 key in the host's encrypted env settings.
7. **App Check (recommended).** Create a reCAPTCHA Enterprise key, register it under
   App Check → Apps, and set `NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY`. Enforce App Check per
   product after you've verified the metrics.

## 3. Deploying rules, indexes and Functions

```bash
npx firebase-tools login
npm run deploy:rules        # firestore.rules, firestore.indexes.json, storage.rules
npm run deploy:indexes      # firestore.indexes.json only (rules unchanged)
npm run deploy:functions    # builds functions/ and deploys
```

**Deploy the indexes before using a real project.** Starting a scan, listing scans, findings and pull requests all use composite indexes. Without them Firestore refuses the query ("The query requires an index"). The app then reports "The database isn't fully set up: a Firestore index this action needs hasn't been deployed" with a reference. New indexes take a few minutes to build; their status is in the Firebase console → Firestore → Indexes. To list what a project has (read-only): `npx firebase-tools firestore:indexes --project <id>`.

On Spark without a bucket, deploy only Firestore: `npx firebase-tools deploy --only firestore:rules,firestore:indexes`. (`npm run deploy:rules` also deploys the Storage rules and fails when the project has no bucket.) With the optional bucket, the Storage rules read Firestore to check membership; on the first deploy, accept the CLI's request to let Storage read Firestore.

## 4. Authentication and sessions

1. The browser signs in with the client SDK (email/password or a Google popup) through
   `services/auth/auth-service.ts`.
2. It sends a fresh ID token (`getIdToken(true)`) to `POST /api/auth/session`. The server:
   - checks the request is same-origin (CSRF);
   - verifies the token and checks revocation;
   - requires sign-in within the last 5 minutes;
   - sets an httpOnly, SameSite=Lax `__session` cookie. `__session` is the only cookie name
     Firebase Hosting forwards.
3. Server code calls `getCurrentUser()` (`lib/auth/current-user.ts`), which verifies the
   cookie on every request, including revocation.
4. On every successful sign-in, the session endpoint creates or refreshes `users/{uid}`
   (`domain/organizations/user-profile.ts`): uid, email, displayName, photoURL and server
   timestamps. It never stores passwords or tokens. It is idempotent, so returning users and
   Google users are reused, never duplicated. The `onUserCreated` Cloud Function does the same
   at account creation when Functions are deployed; it is no longer required.
5. `DELETE /api/auth/session` revokes refresh tokens (signing out every device) and clears the cookie.

### Routing after sign-in

| Situation                                | Where the user goes                                                                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Not signed in, opens a protected page    | `/login?next=<page>` (`proxy.ts`; server layouts also redirect when the cookie is expired or invalid)                      |
| Signs in, no organization yet            | `/onboarding`, then `/dashboard` after creating or joining an organization                                                 |
| Signs in, member of an organization      | the `next` page, else `/dashboard`                                                                                         |
| Signed in, opens `/login` or `/register` | onward (`/dashboard`, or `/onboarding` without an organization)                                                            |
| Member opens `/onboarding`               | `/dashboard`, unless they follow an invite link or choose "Add organization" (`?new=1`)                                    |
| Signs out                                | `/login`. Back can't show protected pages: `SessionGuard` re-checks the session for pages restored from the browser cache. |

Authorization never relies on this routing. Server Actions re-check membership and role, and
Security Rules guard the data.

### Troubleshooting sign-in

- **"Sign-in is temporarily unavailable."** The server cannot use Firebase Admin. The server
  log says `AdminConfigurationError` and explains the fix: set `FIREBASE_SERVICE_ACCOUNT_KEY`
  in `.env.local` (Option A in `.env.example`), or run `gcloud auth application-default login`.
  Then restart the dev server.
- **"Sign-in is not configured correctly."** The browser's `NEXT_PUBLIC_FIREBASE_*` values are
  missing or invalid.
- **Google: "This domain is not authorized for sign-in."** Add the domain under Authentication →
  Settings → Authorized domains.
- **Google: "This sign-in method is not enabled."** Enable the provider under Authentication →
  Sign-in method.

## 5. Data model, rules and indexes

The full collection list is in [architecture.md](architecture.md#data-model-phase-4).

### Firestore rules

| Path                                                           | Read      | Client write                                                                                                       |
| -------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------ |
| `users/{uid}`                                                  | the user  | the user may update `displayName` only (with server `updatedAt`)                                                   |
| `organizations/{orgId}`                                        | viewer+   | none                                                                                                               |
| `members`, `repositories`, `scans`, `pullRequests`, `settings` | viewer+   | none (server only)                                                                                                 |
| `invitations`, `auditLogs`                                     | admin     | none (server only)                                                                                                 |
| `flags`                                                        | viewer+   | none: curation goes through `FlagService` (audited `flag.updated`)                                                 |
| `findings`                                                     | viewer+   | none: triage goes through `FindingService` (Server Actions), which validates transitions and writes an audit entry |
| `patches`                                                      | viewer+   | none: generated, approved and rejected by `PatchService` (only a fingerprint is stored; the change set is rebuilt from the analysed commit)                    |
| `usageImports` (+ `aggregates`)                                | viewer+   | none (server only: validated and processed by Server Actions)                                                      |
| `comments`                                                     | viewer+   | none: `CommentService` checks membership/authorship and audits every change                                        |
| `collectionGroup(members) where uid == me`                     | that user | none                                                                                                               |
| anything else                                                  | denied    | denied                                                                                                             |

Every client write also requires `organizationId == orgId` (where it creates documents),
an exact key allow-list, type and length checks, and `request.time` server timestamps.

### Storage rules

| Path                                   | Read                                | Write                                                                                                     |
| -------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `organizations/{orgId}/imports/{file}` | nobody                              | nobody (usage logs are processed in memory on the server; nothing is uploaded)                            |
| `organizations/{orgId}/patches/{file}` | nobody                              | nobody (change sets are rebuilt from the analysed commit)                                                 |
| `organizations/{orgId}/reports/{file}` | members                             | server only (optional report cache, `REPORT_STORAGE=firebase`)                                            |
| `users/{uid}/avatar`                   | signed-in users                     | the user, ≤ 2 MB, PNG/JPEG/WebP                                                                           |

### Indexes

`firebase/firestore.indexes.json` is **generated** from `domain/data/query-shapes.ts`:

```bash
npm run indexes:generate   # after changing a query shape
npm run deploy:rules       # deploys rules + indexes
```

There are 126 composite indexes, covering flags and findings by
`classification`, `risk`, `score`, repository, branch, environment, `lastUsageDate`,
`createdAt` and `status`. Scans, repositories, usage imports, pull requests, comments and
audit logs have their own. Large free-form fields (`explanation`, `evidence`, `body`,
`description`, `metadata`, …) are excluded from indexing.

## 6. Emulators

**Java 11+ is required** (Java 21 recommended). Check with `java -version`.

```bash
npm run dev:emulators   # emulators + `next dev`, fully wired (recommended)
npm run emulators       # emulators only
npm run test:rules      # Firestore + Storage rules tests
```

| Service     | Port                  |
| ----------- | --------------------- |
| Emulator UI | http://localhost:4000 |
| Auth        | 9099                  |
| Firestore   | 8080                  |
| Storage     | 9199                  |
| Functions   | 5001                  |

How it works:

- Everything runs under the **`demo-feature-flags`** project ID. Demo projects cannot reach real
  Firebase resources, so even an unemulated call fails safely instead of touching production.
- `dev:emulators` builds Functions, then runs `next dev` inside `firebase emulators:exec`. That
  sets `FIREBASE_AUTH_EMULATOR_HOST` / `FIRESTORE_EMULATOR_HOST` / `FIREBASE_STORAGE_EMULATOR_HOST`
  for the Admin SDK, and overrides the `NEXT_PUBLIC_*` values so the browser SDK connects to the
  emulators.
- Emulator data is saved to `.firebase/emulator-data` on exit and re-imported on the next run.
  Delete that folder to reset.
- In the Auth emulator, Google sign-in shows a fake account picker. No real Google account is used.
- Tests use their own emulator ports (`firebase.test.json`: Firestore 18080, Storage 19199, Auth 19099, no UI). `npm run test:rules` and `npm run test:emulator` therefore run next to a `dev:emulators` session and never clear its data. The E2E suite still uses the default ports.

## 7. Admin SDK authentication: emulators or the real project

Run `npm run check:env` first: it says which mode `.env.local` selects and what is missing, by
variable name only (exit code 1 when a required setting is missing).

The Admin SDK (`lib/firebase/server/admin.ts`) picks its credentials in this order:

1. **Emulators.** `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST` and
   `FIREBASE_STORAGE_EMULATOR_HOST` are set (by `npm run dev:emulators`, never by hand). No
   credentials are used. A partial set is refused, and so is
   `NEXT_PUBLIC_USE_FIREBASE_EMULATORS=true` without the hosts (the server would otherwise talk
   to the real project while the browser uses the emulators).
2. **`FIREBASE_SERVICE_ACCOUNT_KEY`.** The service-account JSON, raw or base64. It must belong to
   the same project as `NEXT_PUBLIC_FIREBASE_PROJECT_ID` (`check:env` verifies this).
3. **Application Default Credentials (ADC).** Used on Firebase App Hosting and Cloud Run
   automatically. Locally: `gcloud auth application-default login`, which writes
   `%APPDATA%\gcloud\application_default_credentials.json` (Windows) or
   `~/.config/gcloud/application_default_credentials.json`.

| Goal                          | `.env.local`                                                  | Start with              |
| ----------------------------- | ------------------------------------------------------------- | ----------------------- |
| Local work, no real data      | anything (`dev:emulators` overrides the Firebase values)      | `npm run dev:emulators` |
| Local app on the real project | `NEXT_PUBLIC_USE_FIREBASE_EMULATORS=false` plus option 2 or 3 | `npm run dev`           |

To prove the credentials work, run `LIVE_FIREBASE_ALLOW_WRITES=yes npm run verify:firebase-live`. It writes one probe document and one probe Storage object under `_healthchecks/`, reads them back, compares them and deletes them. Without the variable it only prints the target project.

Without option 2 or 3 in real-project mode, the app starts but every server read or write fails
(sign-in can't create a session cookie). A service-account key is a secret: keep it in
`.env.local` (gitignored) or the hosting secret store, never in the repository. Prefer ADC
locally, since nothing needs to be copied into a file.

## 8. Required values checklist

| Variable                                    | Needed for                           | Where to get it                      |
| ------------------------------------------- | ------------------------------------ | ------------------------------------ |
| `NEXT_PUBLIC_FIREBASE_*` (6 required)       | Any client usage                     | Project settings → Web app           |
| `FIREBASE_SERVICE_ACCOUNT_KEY`              | Server sessions outside Google Cloud | Project settings → Service accounts  |
| `NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY` | App Check                            | reCAPTCHA Enterprise console         |
| Blaze plan                                  | Deploying Functions                  | Firebase console → Usage and billing |
