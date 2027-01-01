#!/usr/bin/env node
/**
 * Starts the Firebase emulators and `next dev` wired to them.
 * Pass --emulators-only to start just the emulators (no Next.js).
 *
 * - Uses the `demo-feature-flags` project ID: demo projects can never reach
 *   production resources, even if a service is not emulated.
 * - `emulators:exec` injects FIREBASE_AUTH_EMULATOR_HOST, FIRESTORE_EMULATOR_HOST
 *   and FIREBASE_STORAGE_EMULATOR_HOST, which the Admin SDK reads directly.
 * - Process env overrides .env.local, so the browser SDK targets the emulators too.
 * - Emulator data persists in .firebase/emulator-data between runs.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const PROJECT_ID = "demo-feature-flags";
const DATA_DIR = ".firebase/emulator-data";

function run(command, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { stdio: "inherit", shell: true, env });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}

await run("npm --prefix functions run build");

const importFlag = existsSync(DATA_DIR) ? `--import=${DATA_DIR}` : "";
const emulatorsOnly = process.argv.includes("--emulators-only");
const command = emulatorsOnly
  ? `npx firebase-tools emulators:start --project ${PROJECT_ID} ${importFlag} --export-on-exit=${DATA_DIR}`
  : `npx firebase-tools emulators:exec --project ${PROJECT_ID} --ui ${importFlag} --export-on-exit=${DATA_DIR} "npx next dev"`;
await run(command, {
  ...process.env,
  NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: `${PROJECT_ID}.firebaseapp.com`,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: `${PROJECT_ID}.appspot.com`,
  NEXT_PUBLIC_FIREBASE_API_KEY: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "demo-api-key",
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID:
    process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || "0",
  NEXT_PUBLIC_FIREBASE_APP_ID: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || "1:0:web:demo",
  NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID: "",
  NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY: "",
  FIREBASE_PROJECT_ID: PROJECT_ID,
  FIREBASE_STORAGE_BUCKET: `${PROJECT_ID}.appspot.com`,
  // firebase-tools allows 10 s to load the functions code. A cold start on Windows
  // (antivirus scanning node_modules) can take ~20 s; warm loads take <1 s.
  FUNCTIONS_DISCOVERY_TIMEOUT: process.env.FUNCTIONS_DISCOVERY_TIMEOUT || "60",
});
