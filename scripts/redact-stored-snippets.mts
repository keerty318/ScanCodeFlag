#!/usr/bin/env node
/**
 * Masks credential-like values in code snippets stored before detection-time
 * redaction existed. See domain/maintenance/redact-stored-snippets.ts.
 *
 *   npm run migrate:redact-snippets -- --project=<id> [--org=<orgId>]          dry run (default)
 *   npm run migrate:redact-snippets -- --project=<id> --apply --confirm=<id>   write
 *
 * Safety:
 *  - Dry run unless --apply. A dry run only reads.
 *  - Against a real project (no FIRESTORE_EMULATOR_HOST), --apply also needs
 *    --confirm=<project id>. Export the database first:
 *      gcloud firestore export gs://<bucket>/backups/$(date +%F) --project <id>
 *  - Idempotent: safe to re-run; already-masked snippets are skipped.
 *  - Credentials: FIREBASE_SERVICE_ACCOUNT_KEY, else Application Default Credentials.
 */
import { applicationDefault, cert, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { redactStoredSnippets } from "@/domain/maintenance/redact-stored-snippets";
import { parseServiceAccount } from "@/lib/env/server";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const projectId = arg("project");
const onlyOrg = arg("org");
const apply = process.argv.includes("--apply");
const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

if (!projectId) {
  console.error("Missing --project=<firebase project id>.");
  process.exit(2);
}
if (apply && !emulator && arg("confirm") !== projectId) {
  console.error(
    `Refusing to write to the real project "${projectId}" without --confirm=${projectId}.`,
  );
  console.error(
    `Export a backup first: gcloud firestore export gs://<bucket>/backups/<date> --project ${projectId}`,
  );
  process.exit(2);
}

const key = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
const app = initializeApp(
  emulator
    ? { projectId }
    : { projectId, credential: key ? cert(parseServiceAccount(key)) : applicationDefault() },
  "redact-stored-snippets",
);
const db = getFirestore(app);
db.settings({ ignoreUndefinedProperties: true });
const store = createAdminDataStore(db);

const orgIds = onlyOrg
  ? [onlyOrg]
  : (await db.collection("organizations").select().get()).docs.map((d) => d.id);
console.log(
  `${apply ? "APPLY" : "DRY RUN"} on ${emulator ? "emulator" : "project"} ${projectId}: ${orgIds.length} organization(s)`,
);

let changed = 0;
for (const orgId of orgIds) {
  const r = await redactStoredSnippets(store, orgId, { apply });
  changed += r.findingsChanged + r.flagStatesChanged;
  console.log(
    `${orgId}: findings ${r.findingsChanged}/${r.findingsScanned}, scan flag states ${r.flagStatesChanged}/${r.flagStatesScanned} ${apply ? "updated" : "would change"}`,
  );
}
console.log(
  apply
    ? `Done: ${changed} document(s) updated.`
    : `Dry run: ${changed} document(s) would change. Re-run with --apply to write.`,
);
