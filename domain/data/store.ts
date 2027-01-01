import type { z } from "zod";

/**
 * Minimal, SDK-agnostic document store used by repositories and services.
 *
 * Implementations:
 *   - lib/firebase/server/admin-data-store.ts  (Firestore Admin SDK, production)
 *   - tests/support/memory-data-store.ts       (in-memory, enforces Firestore semantics)
 *
 * Field operations (serverTimestamp, increment, arrayUnion, arrayRemove) are
 * expressed as `FieldOp` sentinels and translated by each implementation, so
 * domain code never imports a Firebase SDK.
 */

// ---------- field operations ----------

export class FieldOp {
  private constructor(
    readonly kind: "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove",
    readonly value: unknown,
  ) {}
  static serverTimestamp() {
    return new FieldOp("serverTimestamp", null);
  }
  static increment(by: number) {
    return new FieldOp("increment", by);
  }
  static arrayUnion(...values: unknown[]) {
    return new FieldOp("arrayUnion", values);
  }
  static arrayRemove(...values: unknown[]) {
    return new FieldOp("arrayRemove", values);
  }
}

export const serverTimestamp = () => FieldOp.serverTimestamp();
export const increment = (by: number) => FieldOp.increment(by);
export const arrayUnion = (...values: unknown[]) => FieldOp.arrayUnion(...values);
export const arrayRemove = (...values: unknown[]) => FieldOp.arrayRemove(...values);

/** Write payload: each field is either its value or a field operation. */
export type WriteData<T> = { [K in keyof T]?: T[K] | FieldOp };
/** Full document for create/set: every field required (ops allowed). */
export type CreateData<T> = { [K in keyof T]: T[K] | FieldOp };

// ---------- references ----------

export interface CollectionRef<T> {
  readonly path: string;
  readonly schema: z.ZodType<T>;
}

export interface DocRef<T> {
  readonly collection: CollectionRef<T>;
  readonly id: string;
  readonly path: string;
}

export function collectionRef<T>(path: string, schema: z.ZodType<T, unknown>): CollectionRef<T> {
  return { path, schema: schema as z.ZodType<T> };
}

export function docRef<T>(collection: CollectionRef<T>, id: string): DocRef<T> {
  return { collection, id, path: `${collection.path}/${id}` };
}

// ---------- queries ----------

export type WhereOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "array-contains" | "array-contains-any";

export interface WhereClause {
  field: string;
  op: WhereOp;
  value: unknown;
}

export interface OrderClause {
  field: string;
  direction: "asc" | "desc";
}

export interface QuerySpec {
  where?: WhereClause[];
  orderBy?: OrderClause[];
  limit?: number;
  /** Document id of the last item of the previous page. */
  startAfterId?: string;
}

export interface Snapshot<T> {
  id: string;
  data: T;
}

export interface Page<T> {
  items: Snapshot<T>[];
  /** Pass as `startAfterId` to fetch the next page; null when there are no more. */
  nextCursor: string | null;
}

// ---------- store ----------

export interface ReadOps {
  get<T>(ref: DocRef<T>): Promise<Snapshot<T> | null>;
  query<T>(collection: CollectionRef<T>, spec?: QuerySpec): Promise<Snapshot<T>[]>;
}

export interface WriteOps {
  /** Fails if the document exists. */
  create<T>(ref: DocRef<T>, data: CreateData<T>): void;
  /** Creates or replaces; with `merge` only the given fields are written. */
  set<T>(ref: DocRef<T>, data: WriteData<T>, options?: { merge: boolean }): void;
  /** Fails if the document does not exist. */
  update<T>(ref: DocRef<T>, data: WriteData<T>): void;
  delete<T>(ref: DocRef<T>): void;
}

/** Firestore semantics: every read must happen before the first write. */
export interface Transaction extends ReadOps, WriteOps {}

export interface WriteBatch extends WriteOps {
  readonly size: number;
  commit(): Promise<void>;
}

export interface DataStore extends ReadOps {
  newId(collection: CollectionRef<unknown>): string;
  runTransaction<R>(fn: (tx: Transaction) => Promise<R>): Promise<R>;
  batch(): WriteBatch;
  count(collection: CollectionRef<unknown>, spec?: Pick<QuerySpec, "where">): Promise<number>;
}

/** Firestore's per-batch write limit. */
export const MAX_BATCH_WRITES = 500;

/**
 * Applies `write` to each item using as many batches as needed (≤ 500 writes
 * each) and commits them sequentially. Not atomic across batches; callers use
 * it for idempotent bulk operations.
 */
export async function writeInBatches<I>(
  store: DataStore,
  items: readonly I[],
  write: (batch: WriteBatch, item: I) => void,
  writesPerItem = 1,
): Promise<number> {
  const perBatch = Math.max(1, Math.floor(MAX_BATCH_WRITES / writesPerItem));
  let batches = 0;
  for (let i = 0; i < items.length; i += perBatch) {
    const batch = store.batch();
    for (const item of items.slice(i, i + perBatch)) write(batch, item);
    await batch.commit();
    batches++;
  }
  return batches;
}
