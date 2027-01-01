import { orgCollection } from "@/domain/data/collections";
import { stageAuditLog } from "@/domain/data/repositories";
import {
  docRef,
  type CollectionRef,
  type DataStore,
  type Snapshot,
  type WriteBatch,
} from "@/domain/data/store";
import { flagStatesCollection } from "@/domain/scans/artifacts";
import { redactSecrets } from "@/domain/security/redact";

/**
 * One-off, repeatable data fix: masks credential-like values in code snippets
 * stored before detection-time redaction existed (findings.sourceReferences
 * and scans/{id}/flagStates references).
 *
 *  - Dry run by default: reports what would change and writes nothing.
 *  - Idempotent: already-masked snippets are left as they are, so a re-run
 *    changes nothing.
 *  - Only the snippet text changes; no document is created or deleted, and
 *    `updatedAt` is left alone so list ordering doesn't shift.
 *  - When it changes anything, one audit entry is written per organization.
 */

export interface RedactionReport {
  organizationId: string;
  applied: boolean;
  findingsScanned: number;
  findingsChanged: number;
  flagStatesScanned: number;
  flagStatesChanged: number;
}

const PAGE_SIZE = 200;
export const MAINTENANCE_ACTOR = "system:maintenance";

async function forEachPage<T>(
  store: DataStore,
  collection: CollectionRef<T>,
  visit: (items: Snapshot<T>[]) => Promise<void>,
) {
  let startAfterId: string | undefined;
  for (;;) {
    const items = await store.query(collection, {
      limit: PAGE_SIZE,
      ...(startAfterId ? { startAfterId } : {}),
    });
    if (!items.length) return;
    await visit(items);
    if (items.length < PAGE_SIZE) return;
    startAfterId = items.at(-1)!.id;
  }
}

/** Returns the redacted list, or null when nothing changed. */
function redactAll<R>(
  refs: readonly R[],
  get: (r: R) => string,
  set: (r: R, snippet: string) => R,
  flagKey: string,
): R[] | null {
  let changed = false;
  const next = refs.map((r) => {
    const before = get(r);
    const after = redactSecrets(before, { preserve: [flagKey] });
    if (after === before) return r;
    changed = true;
    return set(r, after);
  });
  return changed ? next : null;
}

export async function redactStoredSnippets(
  store: DataStore,
  organizationId: string,
  options: { apply: boolean },
): Promise<RedactionReport> {
  const report: RedactionReport = {
    organizationId,
    applied: options.apply,
    findingsScanned: 0,
    findingsChanged: 0,
    flagStatesScanned: 0,
    flagStatesChanged: 0,
  };
  let batch: WriteBatch | null = null;
  const flush = async () => {
    if (batch?.size) await batch.commit();
    batch = null;
  };
  const write = async (fn: (b: WriteBatch) => void) => {
    if (!options.apply) return;
    batch ??= store.batch();
    fn(batch);
    if (batch.size >= 400) await flush();
  };

  const findings = orgCollection(organizationId, "findings");
  await forEachPage(store, findings, async (items) => {
    for (const f of items) {
      report.findingsScanned++;
      const next = redactAll(
        f.data.sourceReferences,
        (r) => r.snippet,
        (r, snippet) => ({ ...r, snippet }),
        f.data.flagKey,
      );
      if (!next) continue;
      report.findingsChanged++;
      await write((b) => b.update(docRef(findings, f.id), { sourceReferences: next }));
    }
  });

  await forEachPage(store, orgCollection(organizationId, "scans"), async (scans) => {
    for (const scan of scans) {
      const states = flagStatesCollection(organizationId, scan.id);
      await forEachPage(store, states, async (items) => {
        for (const s of items) {
          report.flagStatesScanned++;
          const next = redactAll(
            s.data.references,
            (r) => r.codeSnippet,
            (r, codeSnippet) => ({ ...r, codeSnippet }),
            s.data.flagKey,
          );
          if (!next) continue;
          report.flagStatesChanged++;
          await write((b) => b.update(docRef(states, s.id), { references: next }));
        }
      });
    }
  });

  if (options.apply && (report.findingsChanged || report.flagStatesChanged)) {
    await write((b) =>
      stageAuditLog(store, b, {
        organizationId,
        action: "maintenance.snippets_redacted",
        actorUid: MAINTENANCE_ACTOR,
        actorEmail: null,
        target: { type: "organization", id: organizationId },
        metadata: {
          findingsChanged: report.findingsChanged,
          flagStatesChanged: report.flagStatesChanged,
        },
      }),
    );
  }
  await flush();
  return report;
}
