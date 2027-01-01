# Development guide

## Prerequisites

- Node.js 22+ for the app (developed on Node 24); Cloud Functions run on Node 24 (`functions/package.json` → `engines`)
- npm 10+
- Java 11+ (only for the Firebase emulators and security-rules tests)

## Setup

```bash
npm install
npm --prefix functions install
cp .env.example .env.local       # fill in the Firebase web app config
npx playwright install chromium  # once, for e2e tests
npm run dev                      # http://localhost:3000
```

## Everyday commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Next.js dev server (Turbopack) |
| `npm run lint` | ESLint (Next core-web-vitals + TypeScript rules) |
| `npm run typecheck` | `tsc --noEmit` on the web app |
| `npm test` | Vitest unit + integration tests |
| `npm run test:e2e` | All Playwright suites inside the Auth/Firestore emulators (no Storage emulator: nothing needs it) (needs Java 11+ and a prior `npm run build`): the anonymous `smoke` suite on `next start` (port 3100) and the signed-in 16-step `journey` on an emulator-wired `next dev` (port 3101, dist dir `.next-e2e`) |
| `npm run test:e2e:smoke` | Smoke suite only, without emulators |
| `npm run test:rules` | Firestore + Storage rules tests on the emulator (needs Java) |
| `npm run test:emulator` | Contract tests of the production Firestore `DataStore` on the emulator (needs Java) |
| `npm run test:functions` / `npm run typecheck:functions` | Cloud Functions checks |
| `npm run dev:emulators` | Emulators + `next dev` wired together (`demo-feature-flags`) |
| `npm run emulators` | Emulators only |
| `npm run deploy:rules` / `npm run deploy:functions` | Deploy rules + indexes / Functions |
| `npm run verify` | Everything except e2e and rules, then a production build |

Before opening a PR, run `npm run verify && npm run test:rules && npm run test:emulator && npm run test:e2e`.

The journey (`tests/e2e/journey.spec.ts`) covers: register → login → create organization → connect GitHub through the App install flow → add a repository → CSV usage import → scan with live progress → detected flags → CSV report download → unused-code finding → deletion preview → accept → pull request → merged on GitHub → recorded → reject another cleanup → PR list → audit log → evaluation. GitHub is a local mock (`tests/e2e/mock-github-server.mts`, the same simulated API the integration tests use); real GitHub is never contacted and every `GITHUB_*` setting is overridden. Each run creates a fresh user and organization in the throwaway emulator project `demo-feature-flags`.

## Using the emulators

`npm run dev:emulators` starts the Auth/Firestore/Storage/Functions emulators and `next dev`
already wired to them, under the `demo-feature-flags` project. It needs Java 11+.
See [firebase-setup.md](firebase-setup.md#6-emulators) for details.

## Conventions

- **Where code goes:** see [architecture.md](architecture.md#layering). Components never import
  `firebase/*` directly; go through `repositories/` and `services/`.
- **Adding a workspace section:** add an entry to `NAV_GROUPS` in `lib/navigation.ts`, then
  create `app/(app)/<slug>/page.tsx`. `FeaturePage` provides the header and empty state.
- **States:** every data view handles loading (`PageSkeleton`/`Skeleton`), error
  (route `error.tsx` or inline), empty (`EmptyState`) and success.
- **Validation:** parse all external input (forms, API responses, env) with Zod.
- **Secrets:** only `NEXT_PUBLIC_*` values reach the browser. Server secrets are read via
  `lib/env/server.ts` (guarded by `server-only`) or Firebase Secret Manager in Functions.
- **shadcn components:** add with `npx shadcn@latest add <name>`. Files in `components/ui`
  are generated; keep edits minimal and note them (e.g. `hooks/use-mobile.ts` was rewritten
  with `useSyncExternalStore` to satisfy the React Compiler lint rules).
- **Next.js 16 notes:** `proxy.ts` replaces middleware; `params`, `searchParams` and `cookies()`
  are async; error boundaries receive `retry()`. The bundled docs in
  `node_modules/next/dist/docs/` are authoritative.
