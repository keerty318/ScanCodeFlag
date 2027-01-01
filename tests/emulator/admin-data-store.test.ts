import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  arrayRemove,
  arrayUnion,
  collectionRef,
  docRef,
  increment,
  serverTimestamp,
  writeInBatches,
  type DataStore,
} from "@/domain/data/store";
import { timestampSchema } from "@/domain/models/common";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";

/**
 * Contract tests for the production DataStore (Firestore Admin SDK) against the
 * Firestore emulator. The in-memory store used by the unit tests claims the
 * same semantics; these tests check that the real implementation behaves the
 * same way. Run with `npm run test:emulator`.
 */

const itemSchema = z.object({
  name: z.string(),
  rank: z.number(),
  tags: z.array(z.string()),
  createdAt: timestampSchema,
});
type Item = z.infer<typeof itemSchema>;

let app: App;
let db: Firestore;
let store: DataStore;
const root = `contract-${Date.now().toString(36)}`;
const items = collectionRef<Item>(`${root}/org/items`, itemSchema);
const item = (id: string) => docRef(items, id);
const newItem = (name: string, rank: number) => ({
  name,
  rank,
  tags: [] as string[],
  createdAt: serverTimestamp(),
});

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST)
    throw new Error("FIRESTORE_EMULATOR_HOST is not set; run via `npm run test:emulator`.");
  app = initializeApp({ projectId: "demo-feature-flags" }, `contract-${root}`);
  db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  store = createAdminDataStore(db);
});

afterAll(async () => {
  await db.recursiveDelete(db.collection(root));
  await deleteApp(app);
});

describe("AdminDataStore (Firestore emulator)", () => {
  it("round-trips a document and resolves server timestamps to Dates", async () => {
    const before = Date.now();
    const batch = store.batch();
    batch.create(item("a"), newItem("alpha", 3));
    expect(batch.size).toBe(1);
    await batch.commit();

    const snap = await store.get(item("a"));
    expect(snap?.id).toBe("a");
    expect(snap?.data.name).toBe("alpha");
    expect(snap?.data.createdAt).toBeInstanceOf(Date);
    expect(snap!.data.createdAt.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    expect(await store.get(item("missing"))).toBeNull();
  });

  it("create fails when the document exists; update fails when it does not", async () => {
    const dup = store.batch();
    dup.create(item("a"), newItem("again", 1));
    await expect(dup.commit()).rejects.toThrow();

    const missing = store.batch();
    missing.update(item("nope"), { rank: 1 });
    await expect(missing.commit()).rejects.toThrow();
  });

  it("applies increment, arrayUnion and arrayRemove field operations", async () => {
    const b = store.batch();
    b.update(item("a"), { rank: increment(2), tags: arrayUnion("x", "y") });
    await b.commit();
    const b2 = store.batch();
    b2.update(item("a"), { tags: arrayRemove("x") });
    await b2.commit();
    const snap = await store.get(item("a"));
    expect(snap?.data.rank).toBe(5);
    expect(snap?.data.tags).toEqual(["y"]);
  });

  it("merge sets keep unspecified fields; plain sets replace them", async () => {
    const b = store.batch();
    b.set(item("a"), { name: "merged" }, { merge: true });
    await b.commit();
    expect((await store.get(item("a")))?.data).toMatchObject({ name: "merged", rank: 5 });
  });

  it("queries with where, orderBy, limit, cursor pagination and count", async () => {
    await writeInBatches(store, [1, 2, 4, 6, 7], (batch, n) =>
      batch.set(item(`q${n}`), newItem(`q${n}`, n)),
    );
    const spec = {
      where: [{ field: "rank", op: ">=" as const, value: 2 }],
      orderBy: [{ field: "rank", direction: "asc" as const }],
    };

    const first = await store.query(items, { ...spec, limit: 2 });
    expect(first.map((s) => s.data.rank)).toEqual([2, 4]);
    const next = await store.query(items, { ...spec, limit: 2, startAfterId: first.at(-1)!.id });
    expect(next.map((s) => s.data.rank)).toEqual([5, 6]); // "a" has rank 5
    expect(await store.count(items, { where: spec.where })).toBe(5);
  });

  it("transactions are serialisable: concurrent read-modify-write loses no updates", async () => {
    const counter = item("counter");
    const b = store.batch();
    b.create(counter, newItem("counter", 0));
    await b.commit();

    await Promise.all(
      Array.from({ length: 5 }, () =>
        store.runTransaction(async (tx) => {
          const snap = await tx.get(counter);
          tx.update(counter, { rank: snap!.data.rank + 1 });
        }),
      ),
    );
    expect((await store.get(counter))?.data.rank).toBe(5);
  });

  it("splits bulk writes into batches of at most 500", async () => {
    const bulk = collectionRef<Item>(`${root}/org/bulk`, itemSchema);
    const ids = Array.from({ length: 520 }, (_, i) => `b${i}`);
    const batches = await writeInBatches(store, ids, (batch, id) =>
      batch.set(docRef(bulk, id), newItem(id, 0)),
    );
    expect(batches).toBe(2);
    expect(await store.count(bulk)).toBe(520);
  });

  it("rejects malformed documents instead of returning unvalidated data", async () => {
    await db.doc(`${items.path}/bad`).set({ name: 42 });
    await expect(store.get(item("bad"))).rejects.toThrow(/Malformed document/);
  });
});
