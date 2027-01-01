import { orgCollection, orgDoc, type OrgCollectionModel, ORG_COLLECTIONS } from "@/domain/data/collections";
import { findQueryShape, type SortDirection } from "@/domain/data/query-shapes";
import type {
  CollectionRef,
  DataStore,
  DocRef,
  Page,
  QuerySpec,
  ReadOps,
  Snapshot,
  WhereClause,
} from "@/domain/data/store";

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export interface ListQuery {
  /** Equality filters; undefined values are ignored. */
  equals?: Record<string, unknown>;
  /** A single array-contains filter. */
  contains?: { field: string; value: unknown };
  sort?: { field: string; direction: SortDirection };
  limit?: number;
  cursor?: string | null;
}

export class UnsupportedQueryError extends Error {
  constructor(description: string) {
    super(
      `No index-backed query shape for ${description}. Add it to domain/data/query-shapes.ts and run npm run indexes:generate.`,
    );
    this.name = "UnsupportedQueryError";
  }
}

/**
 * Typed access to one organization-scoped collection. Subclasses add
 * collection-specific queries; every list query is checked against the
 * index catalog before it reaches Firestore.
 */
export class OrgCollectionRepository<N extends keyof typeof ORG_COLLECTIONS> {
  constructor(
    protected readonly store: DataStore,
    readonly name: N,
  ) {}

  collection(organizationId: string): CollectionRef<OrgCollectionModel<N>> {
    return orgCollection(organizationId, this.name);
  }

  ref(organizationId: string, id: string): DocRef<OrgCollectionModel<N>> {
    return orgDoc(organizationId, this.name, id);
  }

  newId(organizationId: string): string {
    return this.store.newId(this.collection(organizationId));
  }

  /** Reads through `reader` (a transaction) when given, else the store. */
  get(organizationId: string, id: string, reader: ReadOps = this.store) {
    return reader.get(this.ref(organizationId, id));
  }

  async getMany(organizationId: string, ids: readonly string[], reader: ReadOps = this.store) {
    const unique = [...new Set(ids)];
    const snaps = await Promise.all(unique.map((id) => this.get(organizationId, id, reader)));
    return new Map(
      snaps.filter((s): s is Snapshot<OrgCollectionModel<N>> => s !== null).map((s) => [s.id, s]),
    );
  }

  protected buildSpec(query: ListQuery): QuerySpec {
    const equals = Object.entries(query.equals ?? {}).filter(([, v]) => v !== undefined);
    const shape = findQueryShape({
      collectionGroup: this.name,
      equality: equals.map(([field]) => field),
      arrayContains: query.contains?.field,
      orderBy: query.sort,
    });
    if (!shape) {
      throw new UnsupportedQueryError(
        `${this.name} where [${equals.map(([f]) => f).join(", ")}]${
          query.contains ? ` contains ${query.contains.field}` : ""
        } order by ${query.sort ? `${query.sort.field} ${query.sort.direction}` : "(none)"}`,
      );
    }
    const where: WhereClause[] = equals.map(([field, value]) => ({ field, op: "==", value }));
    if (query.contains) where.push({ field: query.contains.field, op: "array-contains", value: query.contains.value });
    return {
      where,
      orderBy: query.sort ? [query.sort] : undefined,
      limit: Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE),
      startAfterId: query.cursor ?? undefined,
    };
  }

  /** Cursor-paginated list. Fetches one extra row to know whether a next page exists. */
  async list(organizationId: string, query: ListQuery = {}): Promise<Page<OrgCollectionModel<N>>> {
    const spec = this.buildSpec(query);
    const limit = spec.limit!;
    const rows = await this.store.query(this.collection(organizationId), { ...spec, limit: limit + 1 });
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
  }

  /**
   * Reads every page of a query up to `cap` documents, for views that filter
   * and aggregate in memory (dashboard, /flags, /findings). `truncated` tells
   * the caller the cap was hit.
   */
  async listAll(
    organizationId: string,
    query: Omit<ListQuery, "limit" | "cursor"> = {},
    cap = 2000,
  ): Promise<{ items: Page<OrgCollectionModel<N>>["items"]; truncated: boolean }> {
    const items: Page<OrgCollectionModel<N>>["items"] = [];
    let cursor: string | null = null;
    do {
      const page: Page<OrgCollectionModel<N>> = await this.list(organizationId, {
        ...query,
        limit: Math.min(MAX_PAGE_SIZE, cap - items.length),
        cursor,
      });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && items.length < cap);
    return { items, truncated: cursor !== null };
  }

  async count(organizationId: string, equals: Record<string, unknown> = {}): Promise<number> {
    const where = Object.entries(equals)
      .filter(([, v]) => v !== undefined)
      .map(([field, value]) => ({ field, op: "==" as const, value }));
    return this.store.count(this.collection(organizationId), { where });
  }
}
