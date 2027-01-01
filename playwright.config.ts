import { generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

/**
 * Two suites:
 *   - smoke:   anonymous checks against the production build (`next start`).
 *   - journey: auth flows (auth.spec.ts) and the full signed-in user journey (journey.spec.ts) against the Firebase Emulator
 *              Suite (Auth, Firestore, Storage) with a dev server pointed at it.
 *              It runs when the emulators are up, which `npm run test:e2e`
 *              (scripts/run-e2e.mjs) guarantees.
 *
 * Uncommon default ports; reusing a running server is opt-in, so a different
 * app already on the port fails loudly instead of being tested by mistake.
 */
const SMOKE_PORT = Number(process.env.PORT ?? 3100);
const JOURNEY_PORT = Number(process.env.E2E_JOURNEY_PORT ?? 3101);
const EMULATORS = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST,
);
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? "demo-feature-flags";
const MOCK_GITHUB_PORT = Number(process.env.E2E_MOCK_GITHUB_PORT ?? 3199);
/** Throwaway App key for the mock GitHub (it never leaves this machine; the mock doesn't need to verify it). */
const E2E_APP_KEY = Buffer.from(
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string,
).toString("base64");

/** Emulator-only Firebase config: a `demo-*` project never reaches real Firebase. */
const JOURNEY_ENV: Record<string, string> = {
  NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
  NEXT_PUBLIC_FIREBASE_API_KEY: "demo-api-key",
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: `${PROJECT_ID}.firebaseapp.com`,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: `${PROJECT_ID}.appspot.com`,
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "000000000000",
  NEXT_PUBLIC_FIREBASE_APP_ID: "1:000000000000:web:e2e",
  NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID: "",
  NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY: "",
  FIREBASE_PROJECT_ID: PROJECT_ID,
  FIREBASE_STORAGE_BUCKET: `${PROJECT_ID}.appspot.com`,
  APP_URL: `http://localhost:${JOURNEY_PORT}`,
  // GitHub is the local mock (tests/e2e/mock-github-server.mts), never real GitHub: every
  // GITHUB_* value is overridden so real App credentials in .env.local are never used.
  GITHUB_APP_ID: "1234",
  GITHUB_APP_SLUG: "scancodeflag-e2e",
  GITHUB_APP_CLIENT_ID: "Iv1.e2e",
  GITHUB_APP_CLIENT_SECRET: "e2e-client-secret",
  GITHUB_APP_PRIVATE_KEY: E2E_APP_KEY,
  GITHUB_STATE_SECRET: "e2e-state-secret-0123456789abcdef0123456789",
  GITHUB_WEBHOOK_SECRET: "e2e-webhook-secret-0123456789",
  GITHUB_API_URL: `http://localhost:${MOCK_GITHUB_PORT}/api`,
  GITHUB_WEB_URL: `http://localhost:${MOCK_GITHUB_PORT}`,
  // No real AI provider is called from tests.
  AI_PROVIDER_API_KEY: "",
  SCAN_QUEUE_DRIVER: "inline",
  // The dev server writes to its own dist dir so it never collides with the production build.
  NEXT_DIST_DIR: ".next-e2e",
};

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: { trace: "retain-on-failure" },
  projects: [
    {
      name: "smoke",
      testMatch: /smoke\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${SMOKE_PORT}` },
    },
    ...(EMULATORS
      ? [
          {
            name: "journey",
            testMatch: /(journey|auth)\.spec\.ts/,
            timeout: 10 * 60_000,
            use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${JOURNEY_PORT}` },
          },
        ]
      : []),
  ],
  webServer: [
    {
      command: `npm run start -- -p ${SMOKE_PORT}`,
      url: `http://localhost:${SMOKE_PORT}`,
      reuseExistingServer: process.env.E2E_REUSE_SERVER === "1",
      timeout: 120_000,
    },
    ...(EMULATORS
      ? [
          {
            command: "npx tsx tests/e2e/mock-github-server.mts",
            url: `http://localhost:${MOCK_GITHUB_PORT}/__test/health`,
            reuseExistingServer: false,
            timeout: 60_000,
            env: { ...(process.env as Record<string, string>), MOCK_GITHUB_PORT: String(MOCK_GITHUB_PORT), MOCK_GITHUB_APP_URL: `http://localhost:${JOURNEY_PORT}` },
          },
          {
            command: `npx next dev -p ${JOURNEY_PORT}`,
            url: `http://localhost:${JOURNEY_PORT}/login`,
            reuseExistingServer: false,
            timeout: 240_000,
            env: { ...(process.env as Record<string, string>), ...JOURNEY_ENV },
          },
        ]
      : []),
  ],
});
