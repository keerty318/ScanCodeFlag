#!/usr/bin/env node
/**
 * `npm run test:e2e`: runs the Playwright suites with the Firebase Emulator
 * Suite (Auth, Firestore, Storage) so the full user journey runs against
 * isolated, throwaway data. Requires Java 11+ (for the emulators) and a
 * production build (`npm run build`) for the smoke suite.
 *
 * Fails loudly when a prerequisite is missing: the journey is never skipped
 * silently.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const extraArgs = process.argv.slice(2).join(" ");

function hasJava(env) {
  const r = spawnSync("java", ["-version"], {
    env,
    shell: process.platform === "win32",
    stdio: "ignore",
  });
  return r.status === 0;
}

const env = { ...process.env };
if (!hasJava(env) && env.JAVA_HOME)
  env.PATH = `${join(env.JAVA_HOME, "bin")}${delimiter}${env.PATH}`;
if (!hasJava(env)) {
  console.error(
    "✖ Java 11+ is required for the Firebase emulators. Install it or set JAVA_HOME, then rerun `npm run test:e2e`.",
  );
  process.exit(1);
}
if (!existsSync(".next/BUILD_ID")) {
  console.error("✖ No production build found for the smoke suite. Run `npm run build` first.");
  process.exit(1);
}

const command = `npx playwright test ${extraArgs}`.trim();
const result = spawnSync(
  "npx",
  [
    "firebase-tools",
    "emulators:exec",
    "--only",
    // No Storage emulator: no feature needs Cloud Storage (Firebase Spark plan).
    "auth,firestore",
    "--project",
    "demo-feature-flags",
    JSON.stringify(command),
  ],
  { env, stdio: "inherit", shell: true },
);
process.exit(result.status ?? 1);
