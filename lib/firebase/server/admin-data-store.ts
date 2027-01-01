import "server-only";
import {
  FieldValue,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type Transaction as AdminTransaction,
  type WriteBatch as AdminWriteBatch,
} from "firebase-admin/firestore";
import {
  FieldOp,
  type CollectionRef,
  type DataStore,
  type DocRef,
  type QuerySpec,
  type Snapshot,
  type Transaction,
  type WriteBatch,
  type WriteOps,
} from "@/domain/data/store";
import { getAdminDb } from "@/lib/firebase/server/admin";

/** Firestore Admin SDK implementation of the domain DataStore. */

function toFirestore(data: Record<string, unknown>): DocumentData {
  const out: DocumentData = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (value instanceof FieldOp) {
      switch (value.kind) {
        case "serverTimestamp":
          out[key] = FieldValue.serverTimestamp();
          break;
        case "increment":
          out[key] = FieldValue.increment(value.value as number);
          break;
        case "arrayUnion":
          out[key] = FieldValue.arrayUnion(...(value.value as unknown[]));
          break;
        case "arrayRemove":
          out[key] = FieldValue.arrayRemove(...(value.value as unknown[]));
          break;
      }
    } else {
      // Dates are converted to Timestamps by the Admin SDK.
      out[key] = value;
    }
  }
  return out;
}

function parseSnapshot<T>(collection: CollectionRef<T>, snap: DocumentSnapshot): Snapshot<T> | null {
  if (!snap.exists) return null;
  const result = collection.schema.safeParse(snap.data());
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Malformed document ${snap.ref.path}: ${issue?.path.join(".")} ${issue?.message}`);
  }
  return { id: snap.id, data: result.data };
}

export function createAdminDataStore(db: Firestore = getAdminDb()): DataStore {
  const docOf = <T,>(ref: DocRef<T>) => db.doc(ref.path);

  async function buildQuery<T>(collection: CollectionRef<T>, spec: QuerySpec): Promise<Query> {
    let q: Query = db.collection(collection.path);
    for (const w of spec.where ?? []) q = q.where(w.field, w.op, w.value);
    for (const o of spec.orderBy ?? []) q = q.orderBy(o.field, o.direction);
    if (spec.startAfterId) {
      const cursor = await db.collection(collection.path).doc(spec.startAfterId).get();
      if (cursor.exists) q = q.startAfter(cursor);
    }
    if (spec.limit !== undefined) q = q.limit(spec.limit);
    return q;
  }

  function writer(target: AdminTransaction | AdminWriteBatch): WriteOps {
    // Transaction and WriteBatch share these method signatures.
    const t = target as AdminWriteBatch;
    return {
      create: (ref, data) => void t.create(docOf(ref), toFirestore(data as Record<string, unknown>)),
      set: (ref, data, options) =>
        void t.set(docOf(ref), toFirestore(data as Record<string, unknown>), { merge: options?.merge ?? false }),
      update: (ref, data) => void t.update(docOf(ref), toFirestore(data as Record<string, unknown>)),
      delete: (ref) => void t.delete(docOf(ref)),
    };
  }

  return {
    newId: (collection) => db.collection(collection.path).doc().id,

    get: async (ref) => parseSnapshot(ref.collection, await docOf(ref).get()),

    query: async (collection, spec = {}) => {
      const snap = await (await buildQuery(collection, spec)).get();
      return snap.docs.map((d) => parseSnapshot(collection, d)!);
    },

    count: async (collection, spec = {}) => {
      const agg = await (await buildQuery(collection, spec)).count().get();
      return agg.data().count;
    },

    runTransaction: (fn) =>
      db.runTransaction(async (adminTx) => {
        const tx: Transaction = {
          get: async (ref) => parseSnapshot(ref.collection, await adminTx.get(docOf(ref))),
          query: async (collection, spec = {}) => {
            const snap = await adminTx.get(await buildQuery(collection, spec));
            return snap.docs.map((d) => parseSnapshot(collection, d)!);
          },
          ...writer(adminTx),
        };
        return fn(tx);
      }),

    batch: () => {
      const adminBatch = db.batch();
      let size = 0;
      const ops = writer(adminBatch);
      const counted: WriteOps = {
        create: (...a) => (size++, ops.create(...a)),
        set: (...a) => (size++, ops.set(...a)),
        update: (...a) => (size++, ops.update(...a)),
        delete: (...a) => (size++, ops.delete(...a)),
      };
      const batch: WriteBatch = {
        ...counted,
        get size() {
          return size;
        },
        commit: async () => {
          await adminBatch.commit();
        },
      };
      return batch;
    },
  };
}
