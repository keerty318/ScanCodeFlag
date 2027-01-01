"use client";

import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, type Auth } from "firebase/auth";
import {
  connectFirestoreEmulator,
  getFirestore,
  type Firestore,
} from "firebase/firestore";
import { getClientEnv } from "@/lib/env/client";

/**
 * Browser Firebase SDK singletons. All Firebase access goes through
 * repositories/services built on these getters — never from components.
 */

export const EMULATOR_PORTS = {
  auth: 9099,
  firestore: 8080,
  storage: 9199,
} as const;

let auth: Auth | undefined;
let db: Firestore | undefined;
let appCheckStarted = false;
let appCheck: import("firebase/app-check").AppCheck | undefined;

export function getFirebaseApp(): FirebaseApp {
  if (getApps().length) return getApp();

  const env = getClientEnv();
  const app = initializeApp({
    apiKey: env.NEXT_PUBLIC_FIREBASE_API_KEY,
    authDomain: env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
    projectId: env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    storageBucket: env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
    appId: env.NEXT_PUBLIC_FIREBASE_APP_ID,
    measurementId: env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID,
  });
  void startAppCheck(app);
  return app;
}

/** App Check must start before other services issue requests. */
async function startAppCheck(app: FirebaseApp): Promise<void> {
  const siteKey = getClientEnv().NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY;
  if (appCheckStarted || !siteKey || typeof window === "undefined") return;
  appCheckStarted = true;
  const { initializeAppCheck, ReCaptchaEnterpriseProvider } = await import(
    "firebase/app-check"
  );
  appCheck = initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(siteKey),
    isTokenAutoRefreshEnabled: true,
  });
}

/**
 * Current App Check token for calls to our own API routes (sent as
 * X-Firebase-AppCheck), or null when App Check isn't configured or fails.
 */
export async function getAppCheckToken(): Promise<string | null> {
  if (!appCheck) return null;
  try {
    const { getToken } = await import("firebase/app-check");
    return (await getToken(appCheck, false)).token;
  } catch {
    return null;
  }
}

function emulatorsEnabled(): boolean {
  return getClientEnv().NEXT_PUBLIC_USE_FIREBASE_EMULATORS;
}

export function getFirebaseAuth(): Auth {
  if (!auth) {
    auth = getAuth(getFirebaseApp());
    if (emulatorsEnabled()) {
      connectAuthEmulator(auth, `http://127.0.0.1:${EMULATOR_PORTS.auth}`, {
        disableWarnings: true,
      });
    }
  }
  return auth;
}

export function getDb(): Firestore {
  if (!db) {
    db = getFirestore(getFirebaseApp());
    if (emulatorsEnabled()) {
      connectFirestoreEmulator(db, "127.0.0.1", EMULATOR_PORTS.firestore);
    }
  }
  return db;
}

/** Analytics is optional: skipped on the server, in emulator mode, and where unsupported. */
export async function initAnalytics(): Promise<void> {
  const env = getClientEnv();
  if (typeof window === "undefined" || !env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID) return;
  if (env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS) return;
  const { getAnalytics, isSupported } = await import("firebase/analytics");
  if (await isSupported()) getAnalytics(getFirebaseApp());
}
