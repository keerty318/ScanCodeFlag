/**
 * Catalog of every query shape the app issues against organization
 * collections, and the composite indexes they need.
 *
 *   - Repositories call `assertSupportedQuery()` so an unsupported filter/sort
 *     combination fails fast in tests instead of with a "missing index" error
 *     in production.
 *   - `npm run indexes:generate` writes firebase/firestore.indexes.json from
 *     this catalog; tests/unit/query-shapes.test.ts fails if they drift.
 *
 * Dependency-free on purpose: the generator script imports it directly.
 */

export type SortDirection = "asc" | "desc";

export interface QueryShape {
  collectionGroup: string;
  /** Fields filtered with `==` (or `in`). */
  equality: string[];
  /** Field filtered with `array-contains` (at most one per query in Firestore). */
  arrayContains?: string;
  orderBy?: { field: string; direction: SortDirection };
}

interface ShapeFamily {
  collectionGroup: string;
  /** Filters that may be combined with any facet. */
  optional: string[];
  /** Mutually exclusive filter groups ("pick at most one"). */
  facets: { equality?: string[]; arrayContains?: string }[];
  sorts: { field: string; direction: SortDirection }[];
}

function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((acc, item) => acc.concat(acc.map((s) => [...s, item])), [[]]);
}

function expand(family: ShapeFamily): QueryShape[] {
  const shapes: QueryShape[] = [];
  for (const optional of subsets(family.optional)) {
    for (const facet of [{}, ...family.facets] as ShapeFamily["facets"]) {
      for (const orderBy of family.sorts) {
        shapes.push({
          collectionGroup: family.collectionGroup,
          equality: [...optional, ...(facet.equality ?? [])],
          arrayContains: facet.arrayContains,
          orderBy,
        });
      }
    }
  }
  return shapes;
}

const FLAG_SORTS = [
  { field: "score", direction: "desc" },
  { field: "lastUsageDate", direction: "asc" },
  { field: "createdAt", direction: "desc" },
] as const;

const FINDING_SORTS = [
  { field: "score", direction: "desc" },
  { field: "createdAt", direction: "desc" },
  { field: "lastUsageDate", direction: "asc" },
] as const;

export const QUERY_SHAPES: QueryShape[] = [
  // flags: status × (classification | risk | repository | environment | branch) × sort
  ...expand({
    collectionGroup: "flags",
    optional: ["status"],
    facets: [
      { equality: ["classification"] },
      { equality: ["risk"] },
      { arrayContains: "repositoryIds" },
      { arrayContains: "environments" },
      { arrayContains: "branches" },
    ],
    sorts: [...FLAG_SORTS],
  }),
  // findings: status × (classification | risk | type | flag | repository[+branch] | environment) × sort
  ...expand({
    collectionGroup: "findings",
    optional: ["status"],
    facets: [
      { equality: ["classification"] },
      { equality: ["risk"] },
      { equality: ["type"] },
      { equality: ["flagId"] },
      { equality: ["repositoryId"] },
      { equality: ["repositoryId", "branch"] },
      { equality: ["environment"] },
    ],
    sorts: [...FINDING_SORTS],
  }),
  ...expand({
    collectionGroup: "scans",
    optional: ["status"],
    facets: [{ equality: ["repositoryId"] }, { equality: ["repositoryId", "branch"] }],
    sorts: [{ field: "createdAt", direction: "desc" }],
  }),
  ...expand({
    collectionGroup: "repositories",
    optional: ["status"],
    facets: [{ equality: ["provider"] }],
    sorts: [
      { field: "fullName", direction: "asc" },
      { field: "createdAt", direction: "desc" },
    ],
  }),
  ...expand({
    collectionGroup: "usageImports",
    optional: ["status"],
    facets: [{ equality: ["format"] }, { equality: ["uploadedBy"] }],
    sorts: [{ field: "createdAt", direction: "desc" }],
  }),
  ...expand({
    collectionGroup: "pullRequests",
    optional: ["status"],
    facets: [{ equality: ["repositoryId"] }, { equality: ["flagId"] }],
    sorts: [{ field: "createdAt", direction: "desc" }],
  }),
  // Webhook lookup of a PR by its provider number (equality only: no composite index needed).
  { collectionGroup: "pullRequests", equality: ["repositoryId", "externalNumber"] },
  { collectionGroup: "patches", equality: ["findingId"], orderBy: { field: "createdAt", direction: "desc" } },
  // Code proposals of one scan (report removal statuses; equality only).
  { collectionGroup: "patches", equality: ["findingScanId", "kind"] },
  // Proposals that include a code finding.
  { collectionGroup: "patches", equality: [], arrayContains: "codeFindingIds", orderBy: { field: "createdAt", direction: "desc" } },
  // Code findings: status × (repository | repository+branch | scan | kind) × sort
  ...expand({
    collectionGroup: "codeFindings",
    optional: ["status"],
    facets: [{ equality: ["repositoryId"] }, { equality: ["repositoryId", "branch"] }, { equality: ["scanId"] }, { equality: ["kind"] }],
    sorts: [
      { field: "confidence", direction: "desc" },
      { field: "createdAt", direction: "desc" },
    ],
  }),
  // Reconciling a rescan: every finding of a repository branch (equality only).
  { collectionGroup: "codeFindings", equality: ["repositoryId", "branch"] },
  {
    collectionGroup: "comments",
    equality: ["targetType", "targetId"],
    orderBy: { field: "createdAt", direction: "asc" },
  },
  ...expand({
    collectionGroup: "auditLogs",
    optional: [],
    facets: [{ equality: ["action"] }, { equality: ["actorUserId"] }, { equality: ["resourceType", "resourceId"] }],
    sorts: [{ field: "timestamp", direction: "desc" }],
  }),
  // Simple lookups served by automatic single-field indexes.
  { collectionGroup: "members", equality: ["role"] },
  { collectionGroup: "invitations", equality: ["status"] },
  // One member per GitHub account in an organization.
  { collectionGroup: "githubConnections", equality: ["githubUserId"] },
];

// ---------- matching ----------

export interface QueryDescriptor {
  collectionGroup: string;
  equality: string[];
  arrayContains?: string;
  orderBy?: { field: string; direction: SortDirection };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((f) => b.includes(f));

export function findQueryShape(query: QueryDescriptor): QueryShape | undefined {
  return QUERY_SHAPES.find(
    (s) =>
      s.collectionGroup === query.collectionGroup &&
      sameSet(s.equality, query.equality) &&
      s.arrayContains === query.arrayContains &&
      s.orderBy?.field === query.orderBy?.field &&
      s.orderBy?.direction === query.orderBy?.direction,
  );
}

/**
 * Whether Firestore can serve the query from automatic single-field indexes.
 * True for: no filters + one sort, or a single equality/array-contains filter
 * without a sort (or sorted on that same field).
 */
export function needsCompositeIndex(shape: QueryShape): boolean {
  const filterFields = [...shape.equality, ...(shape.arrayContains ? [shape.arrayContains] : [])];
  if (filterFields.length === 0) return false;
  if (!shape.orderBy) return filterFields.length > 1;
  return !(filterFields.length === 1 && filterFields[0] === shape.orderBy.field);
}

// ---------- index generation ----------

interface IndexField {
  fieldPath: string;
  order?: "ASCENDING" | "DESCENDING";
  arrayConfig?: "CONTAINS";
}

export interface CompositeIndex {
  collectionGroup: string;
  queryScope: "COLLECTION";
  fields: IndexField[];
}

export function compositeIndexFor(shape: QueryShape): CompositeIndex {
  const fields: IndexField[] = [...shape.equality]
    .sort()
    .map((fieldPath) => ({ fieldPath, order: "ASCENDING" as const }));
  if (shape.arrayContains) fields.push({ fieldPath: shape.arrayContains, arrayConfig: "CONTAINS" });
  if (shape.orderBy) {
    fields.push({
      fieldPath: shape.orderBy.field,
      order: shape.orderBy.direction === "asc" ? "ASCENDING" : "DESCENDING",
    });
  }
  return { collectionGroup: shape.collectionGroup, queryScope: "COLLECTION", fields };
}

/** Large or free-form fields excluded from automatic indexing (saves cost, avoids limits). */
export const FIELD_OVERRIDES = [
  {
    collectionGroup: "members",
    fieldPath: "uid",
    indexes: [
      { order: "ASCENDING", queryScope: "COLLECTION" },
      { order: "ASCENDING", queryScope: "COLLECTION_GROUP" },
    ],
  },
  ...[
    ["auditLogs", "metadata"],
    ["findings", "explanation"],
    ["findings", "aiSummary"],
    ["findings", "evidence"],
    ["findings", "sourceReferences"],
    ["findings", "evidenceItems"],
    ["findings", "usageSummary"],
    ["findings", "scoreBreakdown"],
    ["scans", "summary"],
    ["flags", "description"],
    ["comments", "body"],
    ["patches", "diff"],
    ["patches", "files"],
    ["patches", "validation"],
    ["patches", "blockers"],
    ["pullRequests", "description"],
    ["scans", "error"],
    ["usageImports", "error"],
    ["usageImports", "errors"],
  ].map(([collectionGroup, fieldPath]) => ({ collectionGroup, fieldPath, indexes: [] as unknown[] })),
];

export function buildIndexConfig() {
  const seen = new Set<string>();
  const indexes: CompositeIndex[] = [];
  for (const shape of QUERY_SHAPES) {
    if (!needsCompositeIndex(shape)) continue;
    const index = compositeIndexFor(shape);
    const key = JSON.stringify(index);
    if (seen.has(key)) continue;
    seen.add(key);
    indexes.push(index);
  }
  indexes.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { indexes, fieldOverrides: FIELD_OVERRIDES };
}
