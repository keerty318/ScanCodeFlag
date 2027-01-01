import {
  FieldOp,
  type CollectionRef,
  type CreateData,
  type DataStore,
  type DocRef,
  type QuerySpec,
  type ReadOps,
  type Snapshot,
  type Transaction,
  type WriteBatch,
  type WriteData,
  type WriteOps,
} from "@/domain/data/store";

/**
 * In-memory DataStore for tests. Mirrors the Firestore behaviours services
 * rely on: create/update existence checks, field operations, reads-before-writes
 * in transactions, atomic commit, the 500-write batch limit, and query
 * filtering/ordering (including null-ordering and array-contains).
 */

type Doc = Record<string, unknown>;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function compare(a: unknown, b: unknown): number {
  // Firestore orders null before everything else.
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

/** Firestore compares maps/arrays by value (arrayUnion/arrayRemove, equality filters). */
function equal(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

export class MemoryDataStore implements DataStore {
  readonly docs = new Map<string, Doc>();
  private seq = 0;
  /** Count of committed write operations, for batch assertions. */
  commits: { kind: "batch" | "transaction"; writes: number }[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  newId(): string {
    return `id${String(++this.seq).padStart(5, "0")}`;
  }

  // ---------- reads ----------

  async get<T>(ref: DocRef<T>): Promise<Snapshot<T> | null> {
    const raw = this.docs.get(ref.path);
    return raw ? { id: ref.id, data: ref.collection.schema.parse(clone(raw)) } : null;
  }

  async query<T>(collection: CollectionRef<T>, spec: QuerySpec = {}): Promise<Snapshot<T>[]> {
    const prefix = `${collection.path}/`;
    let rows = [...this.docs.entries()]
      .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .map(([path, data]) => ({ id: path.slice(prefix.length), data }));

    for (const w of spec.where ?? []) {
      rows = rows.filter(({ data }) => {
        const v = data[w.field];
        switch (w.op) {
          case "==":
            return equal(v, w.value);
          case "!=":
            return v !== undefined && !equal(v, w.value);
          case "<":
            return compare(v, w.value) < 0;
          case "<=":
            return compare(v, w.value) <= 0;
          case ">":
            return compare(v, w.value) > 0;
          case ">=":
            return compare(v, w.value) >= 0;
          case "in":
            return (w.value as unknown[]).some((x) => equal(v, x));
          case "array-contains":
            return Array.isArray(v) && v.some((x) => equal(x, w.value));
          case "array-contains-any":
            return Array.isArray(v) && v.some((x) => (w.value as unknown[]).some((y) => equal(x, y)));
        }
      });
    }

    const orders = spec.orderBy ?? [];
    rows.sort((a, b) => {
      for (const o of orders) {
        const c = compare(a.data[o.field], b.data[o.field]);
        if (c !== 0) return o.direction === "asc" ? c : -c;
      }
      return a.id.localeCompare(b.id);
    });

    if (spec.startAfterId) {
      const index = rows.findIndex((r) => r.id === spec.startAfterId);
      rows = index === -1 ? [] : rows.slice(index + 1);
    }
    if (spec.limit !== undefined) rows = rows.slice(0, spec.limit);
    return rows.map(({ id, data }) => ({ id, data: collection.schema.parse(clone(data)) }));
  }

  async count(collection: CollectionRef<unknown>, spec: Pick<QuerySpec, "where"> = {}): Promise<number> {
    return (await this.query(collection, spec)).length;
  }

  // ---------- writes ----------

  private resolve(existing: Doc | undefined, data: Record<string, unknown>, now: Date): Doc {
    const out: Doc = { ...(existing ?? {}) };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (value instanceof FieldOp) {
        const current = out[key];
        switch (value.kind) {
          case "serverTimestamp":
            out[key] = now;
            break;
          case "increment":
            out[key] = (typeof current === "number" ? current : 0) + (value.value as number);
            break;
          case "arrayUnion": {
            const arr = Array.isArray(current) ? [...current] : [];
            for (const v of value.value as unknown[]) if (!arr.some((x) => equal(x, v))) arr.push(v);
            out[key] = arr;
            break;
          }
          case "arrayRemove":
            out[key] = (Array.isArray(current) ? current : []).filter(
              (x) => !(value.value as unknown[]).some((v) => equal(x, v)),
            );
            break;
        }
      } else {
        out[key] = clone(value);
      }
    }
    return out;
  }

  private writer(ops: (() => void)[], now: Date, onWrite: () => void): WriteOps {
    return {
      create: <T,>(ref: DocRef<T>, data: CreateData<T>) => {
        onWrite();
        ops.push(() => {
          if (this.docs.has(ref.path)) throw new Error(`ALREADY_EXISTS: ${ref.path}`);
          this.docs.set(ref.path, this.resolve(undefined, data as Doc, now));
        });
      },
      set: <T,>(ref: DocRef<T>, data: WriteData<T>, options?: { merge: boolean }) => {
        onWrite();
        ops.push(() => {
          const base = options?.merge ? this.docs.get(ref.path) : undefined;
          this.docs.set(ref.path, this.resolve(base, data as Doc, now));
        });
      },
      update: <T,>(ref: DocRef<T>, data: WriteData<T>) => {
        onWrite();
        ops.push(() => {
          const existing = this.docs.get(ref.path);
          if (!existing) throw new Error(`NOT_FOUND: ${ref.path}`);
          this.docs.set(ref.path, this.resolve(existing, data as Doc, now));
        });
      },
      delete: <T,>(ref: DocRef<T>) => {
        onWrite();
        ops.push(() => {
          this.docs.delete(ref.path);
        });
      },
    };
  }

  /** Applies ops atomically: on any failure the store is restored. */
  private commit(ops: (() => void)[], kind: "batch" | "transaction") {
    const snapshot = new Map(this.docs);
    try {
      for (const op of ops) op();
      this.commits.push({ kind, writes: ops.length });
    } catch (error) {
      this.docs.clear();
      for (const [k, v] of snapshot) this.docs.set(k, v);
      throw error;
    }
  }

  async runTransaction<R>(fn: (tx: Transaction) => Promise<R>): Promise<R> {
    const ops: (() => void)[] = [];
    let wrote = false;
    const guard = <A extends unknown[], T>(read: (...args: A) => Promise<T>) =>
      (...args: A) => {
        if (wrote) throw new Error("Firestore transactions require all reads before writes");
        return read(...args);
      };
    const reads: ReadOps = {
      get: guard((ref) => this.get(ref)) as ReadOps["get"],
      query: guard((c, s) => this.query(c, s)) as ReadOps["query"],
    };
    const tx: Transaction = { ...reads, ...this.writer(ops, this.now(), () => (wrote = true)) };
    const result = await fn(tx);
    if (ops.length > 500) throw new Error("Transaction exceeds 500 writes");
    this.commit(ops, "transaction");
    return result;
  }

  batch(): WriteBatch {
    const ops: (() => void)[] = [];
    const writes = this.writer(ops, this.now(), () => undefined);
    let committed = false;
    return {
      ...writes,
      get size() {
        return ops.length;
      },
      commit: async () => {
        if (committed) throw new Error("Batch already committed");
        if (ops.length > 500) throw new Error("Batch exceeds 500 writes");
        committed = true;
        this.commit(ops, "batch");
      },
    };
  }
}
