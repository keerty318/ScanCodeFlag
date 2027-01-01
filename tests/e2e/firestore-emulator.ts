/**
 * Direct access to the Firestore EMULATOR for end-to-end assertions on
 * persisted state, and for simulating a crash between two writes. It uses the
 * emulator's REST API with the "owner" token (bypasses rules; emulator only)
 * and refuses to run without FIRESTORE_EMULATOR_HOST.
 */

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-feature-flags";

function base(): string {
  if (!HOST || !PROJECT.startsWith("demo-")) throw new Error("firestore-emulator.ts runs only against the emulator with a demo-* project.");
  return `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
}
const headers = { Authorization: "Bearer owner", "Content-Type": "application/json" };

type Value = { stringValue?: string; integerValue?: string; nullValue?: null; booleanValue?: boolean; timestampValue?: string };
export interface EmulatorDoc {
  /** Full resource name: projects/…/documents/organizations/{org}/pullRequests/{id} */
  name: string;
  fields: Record<string, Value>;
}

/** Every document of a collection id (any parent) whose field equals a string. */
export async function findByField(collectionId: string, field: string, value: string): Promise<EmulatorDoc[]> {
  const response = await fetch(`${base()}:runQuery`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId, allDescendants: true }],
        where: { fieldFilter: { field: { fieldPath: field }, op: "EQUAL", value: { stringValue: value } } },
      },
    }),
  });
  if (!response.ok) throw new Error(`Emulator query failed: HTTP ${response.status}`);
  const rows = (await response.json()) as { document?: EmulatorDoc }[];
  return rows.flatMap((r) => (r.document ? [r.document] : []));
}

/** Sets fields to null, as if the process crashed before writing them. */
export async function setNull(doc: EmulatorDoc, fields: string[]): Promise<void> {
  const mask = fields.map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
  const response = await fetch(`http://${HOST}/v1/${doc.name}?${mask}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ fields: Object.fromEntries(fields.map((f) => [f, { nullValue: null }])) }),
  });
  if (!response.ok) throw new Error(`Emulator update failed: HTTP ${response.status}`);
}

export const str = (doc: EmulatorDoc, field: string): string | null => doc.fields[field]?.stringValue ?? null;
export const int = (doc: EmulatorDoc, field: string): number | null => {
  const v = doc.fields[field]?.integerValue;
  return v === undefined ? null : Number(v);
};
