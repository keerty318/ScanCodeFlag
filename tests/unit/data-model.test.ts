import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findingIdFor, flagIdForKey, fnv1a, repositoryIdFor } from "@/domain/data/ids";
import {
  QUERY_SHAPES,
  buildIndexConfig,
  findQueryShape,
  needsCompositeIndex,
} from "@/domain/data/query-shapes";
import {
  DEFAULT_SETTINGS,
  FINDING_STATUSES,
  FINDING_TRANSITIONS,
  PULL_REQUEST_TRANSITIONS,
  SCAN_STAGE_TRANSITIONS,
  SETTINGS_SCHEMAS,
  SETTINGS_SECTIONS,
  canTransition,
  featureFlagSchema,
  findingSchema,
  repositorySchema,
} from "@/domain/models";

const now = new Date("2026-03-01T00:00:00Z");

describe("firestore indexes", () => {
  it("firebase/firestore.indexes.json matches the query catalog (run npm run indexes:generate)", () => {
    const committed = JSON.parse(readFileSync("firebase/firestore.indexes.json", "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildIndexConfig())));
  });

  it("stays well within Firestore's 200 composite index limit", () => {
    expect(buildIndexConfig().indexes.length).toBeLessThanOrEqual(150);
  });

  it.each([
    ["classification", "flags"],
    ["risk", "flags"],
    ["classification", "findings"],
    ["risk", "findings"],
    ["repositoryId", "findings"],
    ["environment", "findings"],
  ])("indexes %s on %s combined with status and score", (field, collectionGroup) => {
    expect(
      findQueryShape({
        collectionGroup,
        equality: ["status", field],
        orderBy: { field: "score", direction: "desc" },
      }),
    ).toBeDefined();
  });

  it("indexes repository + branch, lastUsageDate and createdAt sorts on findings", () => {
    const base = { collectionGroup: "findings", equality: ["repositoryId", "branch", "status"] };
    for (const orderBy of [
      { field: "score", direction: "desc" },
      { field: "createdAt", direction: "desc" },
      { field: "lastUsageDate", direction: "asc" },
    ] as const) {
      expect(findQueryShape({ ...base, orderBy })).toBeDefined();
    }
  });

  it("indexes array-contains facets for repository, environment and branch on flags", () => {
    for (const arrayContains of ["repositoryIds", "environments", "branches"]) {
      expect(
        findQueryShape({
          collectionGroup: "flags",
          equality: ["status"],
          arrayContains,
          orderBy: { field: "lastUsageDate", direction: "asc" },
        }),
      ).toBeDefined();
    }
  });

  it("knows which shapes the automatic single-field indexes cover", () => {
    expect(
      needsCompositeIndex({
        collectionGroup: "x",
        equality: [],
        orderBy: { field: "score", direction: "desc" },
      }),
    ).toBe(false);
    expect(needsCompositeIndex({ collectionGroup: "x", equality: ["status"] })).toBe(false);
    expect(
      needsCompositeIndex({
        collectionGroup: "x",
        equality: ["status"],
        orderBy: { field: "score", direction: "desc" },
      }),
    ).toBe(true);
    expect(QUERY_SHAPES.length).toBeGreaterThan(100);
  });
});

describe("deterministic ids", () => {
  it("are stable, path-safe and distinguish similar keys", () => {
    expect(fnv1a("abc")).toBe(fnv1a("abc"));
    expect(flagIdForKey("checkout.v2")).toBe(flagIdForKey("checkout.v2"));
    expect(flagIdForKey("checkout.v2")).not.toBe(flagIdForKey("checkout-v2"));
    expect(flagIdForKey("Checkout")).not.toBe(flagIdForKey("checkout"));
    expect(repositoryIdFor("github", "Acme", "Web")).toBe(repositoryIdFor("github", "acme", "web"));
    for (const id of [
      flagIdForKey("a/b:c.d"),
      repositoryIdFor("github", "a.b", "c_d"),
      findingIdFor("stale_flag", "f", "r", "feature/x"),
    ]) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    }
    expect(findingIdFor("stale_flag", "f", "r", "main")).not.toBe(
      findingIdFor("stale_flag", "f", "r", "develop"),
    );
  });
});

describe("models", () => {
  it("applies defaults and requires organizationId on organization-owned documents", () => {
    const repo = repositorySchema.parse({
      organizationId: "org1",
      provider: "github",
      owner: "acme",
      name: "web",
      fullName: "acme/web",
      defaultBranch: "main",
      visibility: "private",
      status: "active",
      createdBy: "u1",
      createdAt: now,
      updatedAt: now,
    });
    expect(repo).toMatchObject({ trackedBranches: [], flagCount: 0, lastScanAt: null });
    expect(repositorySchema.safeParse({ ...repo, organizationId: undefined }).success).toBe(false);
    expect(repositorySchema.safeParse({ ...repo, organizationId: "a/b" }).success).toBe(false);
  });

  it("bounds scores and validates enums", () => {
    const flag = {
      organizationId: "org1",
      key: "k",
      name: "k",
      classification: "release",
      status: "active",
      risk: "low",
      score: 50,
      source: "scan",
      firstSeenAt: now,
      createdAt: now,
      updatedAt: now,
    };
    expect(featureFlagSchema.safeParse(flag).success).toBe(true);
    expect(featureFlagSchema.safeParse({ ...flag, score: 101 }).success).toBe(false);
    expect(featureFlagSchema.safeParse({ ...flag, risk: "extreme" }).success).toBe(false);
    expect(featureFlagSchema.safeParse({ ...flag, key: "has spaces" }).success).toBe(false);
  });

  it("caps evidence to keep documents small", () => {
    const evidence = Array.from({ length: 51 }, (_, i) => ({ filePath: "a.ts", line: i + 1 }));
    expect(findingSchema.shape.evidence.safeParse(evidence).success).toBe(false);
  });

  it("ships valid default settings for every section", () => {
    for (const section of SETTINGS_SECTIONS) {
      expect(SETTINGS_SCHEMAS[section].safeParse(DEFAULT_SETTINGS[section]).success).toBe(true);
    }
  });
});

describe("state machines", () => {
  it("has no transitions out of terminal scan stages", () => {
    for (const s of ["completed", "failed", "cancelled", "partially_completed"] as const)
      expect(SCAN_STAGE_TRANSITIONS[s]).toEqual([]);
  });

  it("only opens a pull request from an approved creation, and merged is final", () => {
    // A PR document starts as `creating` (written only by an explicit approval);
    // `open` is first reached from `creating`, or again when a closed PR is reopened.
    const sources = Object.entries(PULL_REQUEST_TRANSITIONS)
      .filter(([, to]) => (to as readonly string[]).includes("open"))
      .map(([from]) => from)
      .sort();
    expect(sources).toEqual(["closed", "creating"]);
    expect(PULL_REQUEST_TRANSITIONS.merged).toEqual([]);
  });

  it("lets every finding status return to open", () => {
    for (const s of FINDING_STATUSES) {
      if (s !== "open") expect(canTransition(FINDING_TRANSITIONS, s, "open")).toBe(true);
    }
  });

  it("keeps findings server-written in the rules (triage is audited by FindingService)", () => {
    const rules = readFileSync("firebase/firestore.rules", "utf8");
    expect(rules).toMatch(
      /match \/findings\/\{findingId\} \{\s*allow read: if hasRole\(orgId, 'viewer'\);\s*allow write: if false;/,
    );
    expect(FINDING_TRANSITIONS.ignored).toEqual(["open"]);
  });
});
