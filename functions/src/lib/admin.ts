import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

/**
 * Admin SDK inside Cloud Functions uses the runtime service account
 * automatically; no key files are ever needed or allowed here.
 */
if (!getApps().length) initializeApp();

let db: Firestore | undefined;

export function adminDb(): Firestore {
  if (!db) {
    db = getFirestore();
    db.settings({ ignoreUndefinedProperties: true });
  }
  return db;
}
