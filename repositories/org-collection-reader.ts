"use client";

import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit as limitTo,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
  type Firestore,
  type QueryConstraint,
} from "firebase/firestore";
import type { ListQuery } from "@/domain/data/repositories/base";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, UnsupportedQueryError } from "@/domain/data/repositories/base";
import { ORG_COLLECTIONS, orgCollectionPath, type OrgCollectionModel } from "@/domain/data/collections";
import { findQueryShape } from "@/domain/data/query-shapes";
import type { WithId } from "@/domain/models";
import { getDb } from "@/lib/firebase/client/app";
import { zodConverter } from "@/lib/firebase/client/converters";

type Name = keyof typeof ORG_COLLECTIONS;

/**
 * Browser-side typed reads for organization collections (Security Rules
 * apply). Uses the same index catalog as the server repositories, and
 * validates every document with the collection's Zod schema.
 */
export class OrgCollectionReader<N extends Name> {
  private readonly converter;

  constructor(
    readonly name: N,
    private readonly db: () => Firestore = getDb,
  ) {
    this.converter = zodConverter(ORG_COLLECTIONS[name]);
  }

  private ref(organizationId: string) {
    return collection(this.db(), orgCollectionPath(organizationId, this.name)).withConverter(this.converter);
  }

  async get(organizationId: string, id: string): Promise<WithId<OrgCollectionModel<N>> | null> {
    const snap = await getDoc(doc(this.ref(organizationId), id));
    return snap.exists() ? (snap.data() as WithId<OrgCollectionModel<N>>) : null;
  }

  private async constraints(organizationId: string, q: ListQuery): Promise<QueryConstraint[]> {
    const equals = Object.entries(q.equals ?? {}).filter(([, v]) => v !== undefined);
    if (
      !findQueryShape({
        collectionGroup: this.name,
        equality: equals.map(([f]) => f),
        arrayContains: q.contains?.field,
        orderBy: q.sort,
      })
    ) {
      throw new UnsupportedQueryError(`${this.name} (client)`);
    }
    const out: QueryConstraint[] = equals.map(([f, v]) => where(f, "==", v));
    if (q.contains) out.push(where(q.contains.field, "array-contains", q.contains.value));
    if (q.sort) out.push(orderBy(q.sort.field, q.sort.direction));
    if (q.cursor) {
      const cursor = await getDoc(doc(this.ref(organizationId), q.cursor));
      if (cursor.exists()) out.push(startAfter(cursor));
    }
    out.push(limitTo(Math.min(Math.max(q.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE)));
    return out;
  }

  async list(organizationId: string, q: ListQuery = {}): Promise<WithId<OrgCollectionModel<N>>[]> {
    const snap = await getDocs(query(this.ref(organizationId), ...(await this.constraints(organizationId, q))));
    return snap.docs.map((d) => d.data() as WithId<OrgCollectionModel<N>>);
  }

  /** Live single document; null when it doesn't exist. Returns an unsubscribe function. */
  subscribeDoc(
    organizationId: string,
    id: string,
    onNext: (item: WithId<OrgCollectionModel<N>> | null) => void,
    onError: (error: Error) => void,
  ): () => void {
    return onSnapshot(
      doc(this.ref(organizationId), id),
      (snap) => onNext(snap.exists() ? (snap.data() as WithId<OrgCollectionModel<N>>) : null),
      onError,
    );
  }

  /** Live query; returns an unsubscribe function. Cursors aren't supported for live lists. */
  subscribe(
    organizationId: string,
    q: Omit<ListQuery, "cursor">,
    onNext: (items: WithId<OrgCollectionModel<N>>[]) => void,
    onError: (error: Error) => void,
  ): () => void {
    let unsubscribe = () => {};
    let cancelled = false;
    this.constraints(organizationId, q)
      .then((constraints) => {
        if (cancelled) return;
        unsubscribe = onSnapshot(
          query(this.ref(organizationId), ...constraints),
          (snap) => onNext(snap.docs.map((d) => d.data() as WithId<OrgCollectionModel<N>>)),
          onError,
        );
      })
      .catch(onError);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }
}
