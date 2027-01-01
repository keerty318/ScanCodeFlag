#!/usr/bin/env node
/**
 * Real-project persistence check: proves the server can write to Firestore and
 * Cloud Storage with the configured Admin credentials AND read the same data
 * back. It never touches application data:
 *   _healthchecks/{runId}                       one probe document
 *   _healthchecks/{runId}.txt  (Storage)        one probe object
 * Both are read back, compared, then deleted. The `_healthchecks` path is
 * denied to every client by the rules' default-deny.
 *
 *   npm run verify:firebase-live                               # emulators (FIRESTORE_EMULATOR_HOST set) or dry run
 *   LIVE_FIREBASE_ALLOW_WRITES=yes npm run verify:firebase-live  # real project: explicit consent required
 *
 * Credentials come from the normal Admin resolution (lib/firebase/server/admin.ts):
 * emulators, FIREBASE_SERVICE_ACCOUNT_KEY, or Application Default Credentials.
 * Nothing secret is printed: only the project id, paths and pass/fail.
 */
import { randomUUID } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getAdminDb, getAdminStorage } from "@/lib/firebase/server/admin";
import { getServerEnv, usingFirebaseEmulators } from "@/lib/env/server";

const env = getServerEnv();
const projectId = env.FIREBASE_PROJECT_ID ?? env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "(unset)";
const emulated = usingFirebaseEmulators(env);
console.log(`Project: ${projectId} (${emulated ? "EMULATORS" : "REAL PROJECT"})`);
if (!emulated && process.env.LIVE_FIREBASE_ALLOW_WRITES !== "yes") {
  console.log(
    "Dry run: set LIVE_FIREBASE_ALLOW_WRITES=yes to write and read back one probe document and one probe file.",
  );
  process.exit(0);
}

const runId = `probe-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
const docPath = `_healthchecks/${runId}`;
const filePath = `_healthchecks/${runId}.txt`;
const payload = { runId, purpose: "ScanCodeFlag persistence check", nested: { items: [1, 2, 3] } };
const fileText = `ScanCodeFlag persistence check ${runId}\n`;

/** A failed check inside the try: throw so the probe data is still deleted. */
const check = (message: string): never => {
  throw new Error(message);
};

const db = getAdminDb();
const bucket = getAdminStorage().bucket();
let wroteDoc = false;
let wroteFile = false;
try {
  await db.doc(docPath).set({ ...payload, createdAt: FieldValue.serverTimestamp() });
  wroteDoc = true;
  const snap = await db.doc(docPath).get();
  const back = snap.data();
  if (!snap.exists || !back) check(`Firestore: ${docPath} was written but couldn't be read back.`);
  if (
    back!.runId !== payload.runId ||
    JSON.stringify(back!.nested) !== JSON.stringify(payload.nested)
  )
    check("Firestore: read-back differs from what was written.");
  if (!(back!.createdAt instanceof Timestamp))
    check("Firestore: the server timestamp wasn't resolved.");
  console.log(
    `✔ Firestore: wrote and read back ${docPath} (server timestamp ${(back!.createdAt as Timestamp).toDate().toISOString()})`,
  );

  await bucket
    .file(filePath)
    .save(Buffer.from(fileText), { contentType: "text/plain", resumable: false });
  wroteFile = true;
  const [bytes] = await bucket.file(filePath).download();
  if (bytes.toString("utf8") !== fileText)
    check("Storage: read-back differs from what was written.");
  console.log(`✔ Storage: wrote and read back gs://${bucket.name}/${filePath}`);
} catch (error) {
  console.error(
    `✖ Persistence check failed: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`,
  );
  process.exitCode = 1;
} finally {
  if (wroteDoc)
    await db
      .doc(docPath)
      .delete()
      .catch(() => console.error(`! Couldn't delete ${docPath}; delete it by hand.`));
  if (wroteFile)
    await bucket
      .file(filePath)
      .delete({ ignoreNotFound: true })
      .catch(() => console.error(`! Couldn't delete ${filePath}; delete it by hand.`));
}
if (!process.exitCode)
  console.log("✔ Probe data deleted. Persistence works with these credentials.");
