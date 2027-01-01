import "server-only";
import {
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
  type AppOptions,
} from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage, type Storage } from "firebase-admin/storage";
import {
  getServerEnv,
  parseServiceAccount,
  usingFirebaseEmulators,
  type ServerEnv,
} from "@/lib/env/server";

/**
 * Firebase Admin SDK for Next.js server code (Route Handlers, Server Actions,
 * Server Components). Admin bypasses Security Rules, so every caller must
 * authorize the request itself (see lib/auth/*).
 *
 * Credential resolution, in order:
 *   1. Emulators (FIREBASE_AUTH_EMULATOR_HOST / FIRESTORE_EMULATOR_HOST): no credentials.
 *   2. FIREBASE_SERVICE_ACCOUNT_KEY: explicit service account (raw or base64 JSON).
 *   3. Application Default Credentials (Firebase App Hosting, Cloud Run, gcloud auth).
 */

const ADMIN_APP_NAME = "ffm-admin";

export function buildAdminOptions(env: ServerEnv): AppOptions {
  const projectId = env.FIREBASE_PROJECT_ID ?? env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const storageBucket = env.FIREBASE_STORAGE_BUCKET ?? env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  if (!projectId) {
    throw new Error("Firebase Admin needs FIREBASE_PROJECT_ID or NEXT_PUBLIC_FIREBASE_PROJECT_ID");
  }

  assertConsistentEmulatorSetup(env);
  if (usingFirebaseEmulators(env)) return { projectId, storageBucket };

  const credential = env.FIREBASE_SERVICE_ACCOUNT_KEY
    ? cert(parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_KEY))
    : applicationDefault();
  return { projectId, storageBucket, credential };
}

/**
 * Emulators are all or nothing. A partial setup would send some traffic to the
 * real project (e.g. Storage writes using Application Default Credentials while
 * Firestore is emulated), and a browser on the emulators with a server on the
 * real project fails sign-in in confusing ways. Storage is used only by the
 * optional report cache (REPORT_STORAGE=firebase), so only then is its emulator required.
 */
function assertConsistentEmulatorSetup(env: ServerEnv): void {
  const hosts = ["FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST", ...(env.REPORT_STORAGE === "firebase" || env.FIREBASE_STORAGE_EMULATOR_HOST ? (["FIREBASE_STORAGE_EMULATOR_HOST"] as const) : [])] as const;
  const set = hosts.filter((name) => env[name]);
  if (set.length && set.length < hosts.length) {
    const missing = hosts.filter((name) => !env[name]);
    throw new Error(`Partial Firebase emulator setup: ${set.join(", ")} set but ${missing.join(", ")} missing. Start all emulators (npm run dev:emulators) or unset them.`);
  }
  if (env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS && !set.length) {
    throw new Error("NEXT_PUBLIC_USE_FIREBASE_EMULATORS=true but the server has no emulator hosts, so it would use the real project. Run npm run dev:emulators, or set it to false.");
  }
}

export function getAdminApp(): App {
  if (getApps().some((a) => a.name === ADMIN_APP_NAME)) return getApp(ADMIN_APP_NAME);
  return initializeApp(buildAdminOptions(getServerEnv()), ADMIN_APP_NAME);
}

export function getAdminAuth(): Auth {
  return getAuth(getAdminApp());
}

/**
 * Cached on globalThis: dev-server hot reloads re-evaluate this module while
 * the Admin app (and its Firestore instance) survives, and `settings()` may
 * only be called once per instance.
 */
const firestoreCache = globalThis as typeof globalThis & { __ffmAdminFirestore?: Firestore };

export function getAdminDb(): Firestore {
  if (!firestoreCache.__ffmAdminFirestore) {
    const firestore = getFirestore(getAdminApp());
    firestore.settings({ ignoreUndefinedProperties: true });
    firestoreCache.__ffmAdminFirestore = firestore;
  }
  return firestoreCache.__ffmAdminFirestore;
}

export function getAdminStorage(): Storage {
  return getStorage(getAdminApp());
}
