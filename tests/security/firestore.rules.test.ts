import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

/**
 * Users:
 *   orgA: alice (admin), maya (maintainer), victor (viewer)
 *   orgB: bob (admin) — must never see or touch orgA data
 */
let env: RulesTestEnvironment;

const db = (uid: string | null) =>
  uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore();

const T0 = new Date("2026-01-01T00:00:00Z");

const ORG_COLLECTIONS = [
  "repositories",
  "scans",
  "flags",
  "findings",
  "usageImports",
  "pullRequests",
  "comments",
  "settings",
  "members",
  "invitations",
  "auditLogs",
  "integrations",
  "patches",
  "codeFindings",
] as const;
const ADMIN_ONLY_READ = new Set(["invitations", "auditLogs"]);
const SERVER_ONLY = ["repositories", "scans", "findings", "flags", "comments", "patches", "pullRequests", "settings", "members", "invitations", "auditLogs", "integrations", "usageImports", "codeFindings"] as const;

function seedDoc(org: string, name: (typeof ORG_COLLECTIONS)[number]): [string, Record<string, unknown>] {
  const base = { organizationId: org, createdAt: T0, updatedAt: T0 };
  switch (name) {
    case "members":
      return [`organizations/${org}/members/seeded`, { ...base, uid: "seeded", role: "viewer" }];
    case "flags":
      return [
        `organizations/${org}/flags/f1`,
        { ...base, key: "checkout.v2", name: "Checkout", description: "", tags: [], owner: null, classification: "release", score: 40, status: "active" },
      ];
    case "findings":
      return [
        `organizations/${org}/findings/x1`,
        { ...base, flagId: "f1", status: "open", score: 80, assigneeUid: null, statusReason: null, statusChangedBy: null, statusChangedAt: null },
      ];
    case "comments":
      return [`organizations/${org}/comments/c1`, { ...base, targetType: "flag", targetId: "f1", authorUid: "victor", body: "hi", editedAt: null }];
    case "integrations":
      return [
        `organizations/${org}/integrations/github`,
        { ...base, provider: "github", installationId: "123", accountLogin: "acme", status: "active" },
      ];
    case "settings":
      return [`organizations/${org}/settings/general`, { ...base, section: "general", staleAfterDays: 30 }];
    default:
      return [`organizations/${org}/${name}/d1`, { ...base, status: "active" }];
  }
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-feature-flags",
    firestore: { rules: readFileSync("firebase/firestore.rules", "utf8") },
  });
});

afterAll(async () => {
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    const members: [string, string, string][] = [
      ["orgA", "alice", "admin"],
      ["orgA", "maya", "maintainer"],
      ["orgA", "victor", "viewer"],
      ["orgB", "bob", "admin"],
    ];
    for (const [org, uid, role] of members) {
      await setDoc(doc(f, `organizations/${org}/members/${uid}`), { organizationId: org, uid, role });
    }
    for (const org of ["orgA", "orgB"]) {
      await setDoc(doc(f, `organizations/${org}`), { name: org });
      for (const name of ORG_COLLECTIONS) {
        const [path, data] = seedDoc(org, name);
        await setDoc(doc(f, path), data);
      }
    }
    await setDoc(doc(f, "users/alice"), { uid: "alice", displayName: "Alice", email: "a@x.co" });
  });
});

// ============================================================ isolation

describe("organization isolation", () => {
  it("denies unauthenticated access to everything", async () => {
    await assertFails(getDoc(doc(db(null), "organizations/orgA")));
    for (const name of ORG_COLLECTIONS) {
      await assertFails(getDoc(doc(db(null), seedDoc("orgA", name)[0])));
    }
  });

  it("denies an admin of another organization every orgA document and list", async () => {
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA")));
    for (const name of ORG_COLLECTIONS) {
      await assertFails(getDoc(doc(db("bob"), seedDoc("orgA", name)[0])));
      await assertFails(getDocs(collection(db("bob"), `organizations/orgA/${name}`)));
    }
  });

  it("lets members read their own organization's data according to role", async () => {
    for (const name of ORG_COLLECTIONS) {
      const path = seedDoc("orgA", name)[0];
      await assertSucceeds(getDoc(doc(db("alice"), path)));
      if (ADMIN_ONLY_READ.has(name)) {
        await assertFails(getDoc(doc(db("maya"), path)));
        await assertFails(getDoc(doc(db("victor"), path)));
      } else {
        await assertSucceeds(getDoc(doc(db("victor"), path)));
      }
    }
  });

  it("allows listing flags and findings only within one's organization", async () => {
    await assertSucceeds(getDocs(query(collection(db("victor"), "organizations/orgA/flags"), where("status", "==", "active"))));
    await assertFails(getDocs(collection(db("victor"), "organizations/orgB/findings")));
  });

  it("denies unknown collections and top-level paths", async () => {
    await assertFails(getDoc(doc(db("alice"), "anything/else")));
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/unknown/x"), { a: 1 }));
  });
});

// ============================================================ server-only data

describe("server-only collections", () => {
  it("blocks even admins from writing server-managed data", async () => {
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA"), { name: "renamed" }));
    for (const name of SERVER_ONLY) {
      const [path] = seedDoc("orgA", name);
      await assertFails(setDoc(doc(db("alice"), `organizations/orgA/${name}/new`), { organizationId: "orgA" }));
      await assertFails(updateDoc(doc(db("alice"), path), { status: "hacked" }));
      await assertFails(deleteDoc(doc(db("alice"), path)));
    }
  });

  it("keeps scan working state (flagStates) server-only", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "organizations/orgA/scans/d1/flagStates/f1"), { organizationId: "orgA", flagKey: "x" });
    });
    for (const uid of ["alice", "maya", "victor", "bob"]) {
      await assertFails(getDoc(doc(db(uid), "organizations/orgA/scans/d1/flagStates/f1")));
      await assertFails(getDocs(collection(db(uid), "organizations/orgA/scans/d1/flagStates")));
      await assertFails(setDoc(doc(db(uid), "organizations/orgA/scans/d1/flagStates/f2"), { organizationId: "orgA" }));
    }
  });

  it("keeps the per-file inventory (fileCoverage) server-only: pages read it through the server", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "organizations/orgA/scans/d1/fileCoverage/listing-0"), { organizationId: "orgA", entries: [] });
    });
    for (const uid of ["alice", "maya", "victor", "bob"]) {
      await assertFails(getDoc(doc(db(uid), "organizations/orgA/scans/d1/fileCoverage/listing-0")));
      await assertFails(getDocs(collection(db(uid), "organizations/orgA/scans/d1/fileCoverage")));
      await assertFails(setDoc(doc(db(uid), "organizations/orgA/scans/d1/fileCoverage/listing-1"), { organizationId: "orgA" }));
    }
  });

  it("keeps unused-code analysis working data (codeFiles, codePaths) server-only", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "organizations/orgA/scans/d1/codeFiles/f1"), { organizationId: "orgA", path: "src/a.ts" });
      await setDoc(doc(ctx.firestore(), "organizations/orgA/scans/d1/codePaths/chunk-0"), { organizationId: "orgA", paths: ["src/a.ts"] });
    });
    for (const uid of ["alice", "maya", "victor", "bob"]) {
      for (const sub of ["codeFiles/f1", "codePaths/chunk-0"]) {
        await assertFails(getDoc(doc(db(uid), `organizations/orgA/scans/d1/${sub}`)));
        await assertFails(setDoc(doc(db(uid), `organizations/orgA/scans/d1/${sub}`), { organizationId: "orgA" }));
      }
    }
  });

  it("lets members read code findings of their own organization only, and no client decide them", async () => {
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/codeFindings/d1")));
    await assertSucceeds(getDocs(collection(db("maya"), "organizations/orgA/codeFindings")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/codeFindings/d1")));
    await assertFails(getDocs(collection(db("bob"), "organizations/orgA/codeFindings")));
    // Accept/reject only through the audited server path.
    for (const uid of ["alice", "maya"]) await assertFails(updateDoc(doc(db(uid), "organizations/orgA/codeFindings/d1"), { status: "accepted" }));
  });

  it("prevents members from escalating their own role", async () => {
    await assertFails(updateDoc(doc(db("maya"), "organizations/orgA/members/maya"), { role: "admin" }));
    await assertFails(setDoc(doc(db("maya"), "organizations/orgB/members/maya"), { uid: "maya", role: "admin" }));
  });

  it("prevents bootstrapping an organization or a membership from the client", async () => {
    // A brand-new organization the caller would "own".
    await assertFails(setDoc(doc(db("bob"), "organizations/orgC"), { name: "mine", createdBy: "bob" }));
    await assertFails(setDoc(doc(db("bob"), "organizations/orgC/members/bob"), { organizationId: "orgC", uid: "bob", role: "admin" }));
    // Joining an existing organization, or replacing one's own membership wholesale.
    await assertFails(setDoc(doc(db("bob"), "organizations/orgA/members/bob"), { organizationId: "orgA", uid: "bob", role: "viewer" }));
    await assertFails(setDoc(doc(db("victor"), "organizations/orgA/members/victor"), { organizationId: "orgA", uid: "victor", role: "admin" }));
    await assertFails(deleteDoc(doc(db("victor"), "organizations/orgA/members/alice")));
  });

  it("denies every unauthenticated write", async () => {
    await assertFails(setDoc(doc(db(null), "organizations/orgZ"), { name: "anon" }));
    await assertFails(setDoc(doc(db(null), "users/anon"), { uid: "anon" }));
    for (const name of ORG_COLLECTIONS) {
      const [path] = seedDoc("orgA", name);
      await assertFails(setDoc(doc(db(null), `organizations/orgA/${name}/anon`), { organizationId: "orgA" }));
      await assertFails(updateDoc(doc(db(null), path), { status: "hacked" }));
      await assertFails(deleteDoc(doc(db(null), path)));
    }
  });

  it("denies all client access to installation claims", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "githubInstallations/123"), { organizationId: "orgA" });
    });
    await assertFails(getDoc(doc(db("alice"), "githubInstallations/123")));
    await assertFails(setDoc(doc(db("bob"), "githubInstallations/456"), { organizationId: "orgB" }));
  });

  it("allows only own memberships in collection-group queries", async () => {
    await assertSucceeds(getDocs(query(collectionGroup(db("alice"), "members"), where("uid", "==", "alice"))));
    await assertFails(getDocs(query(collectionGroup(db("alice"), "members"), where("uid", "==", "bob"))));
    await assertFails(getDocs(collectionGroup(db("alice"), "members")));
  });
});

// ============================================================ users

describe("user profiles", () => {
  it("lets users read and rename only their own profile", async () => {
    await assertSucceeds(getDoc(doc(db("alice"), "users/alice")));
    await assertFails(getDoc(doc(db("bob"), "users/alice")));
    await assertSucceeds(updateDoc(doc(db("alice"), "users/alice"), { displayName: "Alice L", updatedAt: serverTimestamp() }));
  });

  it("blocks protected fields, missing server timestamps and profile creation", async () => {
    const alice = db("alice");
    await assertFails(updateDoc(doc(alice, "users/alice"), { email: "x@y.co", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(alice, "users/alice"), { displayName: "No timestamp" }));
    await assertFails(updateDoc(doc(alice, "users/alice"), { displayName: "", updatedAt: serverTimestamp() }));
    await assertFails(setDoc(doc(alice, "users/alice2"), { uid: "alice2" }));
  });
});

// ============================================================ flags

describe("flags", () => {
  const curate = (uid: string, data: Record<string, unknown>) =>
    updateDoc(doc(db(uid), "organizations/orgA/flags/f1"), { updatedAt: serverTimestamp(), ...data });

  it("are readable by members of the organization only", async () => {
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/flags/f1")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/flags/f1")));
  });

  it("can't be written by any client, even admins (curation is audited server-side)", async () => {
    for (const uid of ["alice", "maya", "victor", "bob"]) {
      await assertFails(curate(uid, { description: "New checkout flow" }));
      await assertFails(curate(uid, { score: 0 }));
    }
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/flags/new"), seedDoc("orgA", "flags")[1]));
    await assertFails(deleteDoc(doc(db("alice"), "organizations/orgA/flags/f1")));
  });
});

// ============================================================ findings

describe("findings", () => {
  const triage = (uid: string, data: Record<string, unknown>) =>
    updateDoc(doc(db(uid), "organizations/orgA/findings/x1"), {
      statusChangedBy: uid,
      statusChangedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      ...data,
    });

  it("are readable by every member of the organization only", async () => {
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/findings/x1")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/findings/x1")));
  });

  it("cannot be triaged directly by clients, even admins (the audited server path is required)", async () => {
    for (const uid of ["alice", "maya", "victor", "bob"]) {
      await assertFails(triage(uid, { status: "reviewed" }));
      await assertFails(triage(uid, { status: "approved" }));
    }
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/findings/new"), { organizationId: "orgA", status: "open" }));
    await assertFails(deleteDoc(doc(db("alice"), "organizations/orgA/findings/x1")));
  });
});

// ============================================================ usage imports

describe("usage imports", () => {
  it("are readable by members (with aggregates) and written only by the server", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "organizations/orgA/usageImports/d1/aggregates/a1"), { organizationId: "orgA", evaluations: 5 });
    });
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/usageImports/d1/aggregates/a1")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/usageImports/d1/aggregates/a1")));
    await assertFails(setDoc(doc(db("maya"), "organizations/orgA/usageImports/new"), { organizationId: "orgA", status: "pending" }));
    await assertFails(updateDoc(doc(db("alice"), "organizations/orgA/usageImports/d1"), { status: "completed" }));
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/usageImports/d1/aggregates/x"), { evaluations: 1 }));
  });
});

// ============================================================ comments

describe("comments", () => {
  const comment = (uid: string, overrides: Record<string, unknown> = {}) => ({
    organizationId: "orgA",
    targetType: "finding",
    targetId: "x1",
    authorUid: uid,
    authorName: "Someone",
    body: "Looks safe to remove.",
    editedAt: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  });

  it("are readable by members only", async () => {
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/comments/c1")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/comments/c1")));
  });

  it("can't be created, edited or deleted by clients (CommentService audits every change)", async () => {
    for (const uid of ["alice", "maya", "victor"]) {
      await assertFails(setDoc(doc(db(uid), "organizations/orgA/comments/new"), comment(uid)));
      await assertFails(updateDoc(doc(db(uid), "organizations/orgA/comments/c1"), { body: "Edited", editedAt: serverTimestamp(), updatedAt: serverTimestamp() }));
      await assertFails(deleteDoc(doc(db(uid), "organizations/orgA/comments/c1")));
    }
    await assertFails(setDoc(doc(db("bob"), "organizations/orgA/comments/new"), comment("bob")));
  });
});

// ============================================================ server-only top-level data

describe("server-only top-level collections", () => {
  it("deny every client access to rate limit counters and installation claims", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "rateLimits/abc"), { policy: "login", count: 3 });
    });
    for (const uid of ["alice", "victor", "bob", null]) {
      await assertFails(getDoc(doc(db(uid), "rateLimits/abc")));
      await assertFails(setDoc(doc(db(uid), "rateLimits/abc"), { policy: "login", count: 0 }));
      await assertFails(deleteDoc(doc(db(uid), "rateLimits/abc")));
    }
  });

  it("deny every client access to webhook delivery records", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "githubWebhookDeliveries/d-1"), { event: "pull_request", organizationId: "orgA" });
    });
    for (const uid of ["alice", "victor", "bob", null]) {
      await assertFails(getDoc(doc(db(uid), "githubWebhookDeliveries/d-1")));
      await assertFails(setDoc(doc(db(uid), "githubWebhookDeliveries/d-2"), { event: "ping" }));
      await assertFails(deleteDoc(doc(db(uid), "githubWebhookDeliveries/d-1")));
    }
  });

  it("deny writing audit logs, even for admins, and reading them for non-admins", async () => {
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/auditLogs/forged"), { organizationId: "orgA", action: "auth.login", actorUserId: "alice" }));
    await assertFails(updateDoc(doc(db("alice"), seedDoc("orgA", "auditLogs")[0]), { action: "scan.completed" }));
    await assertFails(deleteDoc(doc(db("alice"), seedDoc("orgA", "auditLogs")[0])));
    await assertSucceeds(getDoc(doc(db("alice"), seedDoc("orgA", "auditLogs")[0])));
    await assertFails(getDoc(doc(db("maya"), seedDoc("orgA", "auditLogs")[0])));
  });
});

// ============================================================ GitHub connections (per member)

describe("GitHub connections", () => {
  const connection = (uid: string, login: string) => ({ organizationId: "orgA", uid, githubUserId: "1", githubLogin: login, installationId: "123", status: "connected", lastVerifiedAt: T0, endedAt: null, createdAt: T0, updatedAt: T0 });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const f = ctx.firestore();
      await setDoc(doc(f, "organizations/orgA/githubConnections/maya"), connection("maya", "maya-gh"));
      await setDoc(doc(f, "organizations/orgA/githubConnections/victor"), connection("victor", "victor-gh"));
    });
  });

  it("are readable by the person themselves and by their organization's admins only", async () => {
    await assertSucceeds(getDoc(doc(db("maya"), "organizations/orgA/githubConnections/maya")));
    await assertSucceeds(getDoc(doc(db("victor"), "organizations/orgA/githubConnections/victor")));
    await assertSucceeds(getDoc(doc(db("alice"), "organizations/orgA/githubConnections/maya")));
    // Another member's GitHub account isn't theirs to see, nor another organization's.
    await assertFails(getDoc(doc(db("maya"), "organizations/orgA/githubConnections/victor")));
    await assertFails(getDoc(doc(db("bob"), "organizations/orgA/githubConnections/maya")));
    await assertFails(getDoc(doc(db(null), "organizations/orgA/githubConnections/maya")));
    await assertFails(getDocs(collection(db("maya"), "organizations/orgA/githubConnections")));
    await assertSucceeds(getDocs(collection(db("alice"), "organizations/orgA/githubConnections")));
  });

  it("can't be written by any client, even to link one's own account", async () => {
    await assertFails(setDoc(doc(db("maya"), "organizations/orgA/githubConnections/maya"), connection("maya", "someone-else")));
    await assertFails(updateDoc(doc(db("maya"), "organizations/orgA/githubConnections/maya"), { status: "disconnected" }));
    await assertFails(setDoc(doc(db("alice"), "organizations/orgA/githubConnections/victor"), connection("victor", "x")));
    await assertFails(deleteDoc(doc(db("alice"), "organizations/orgA/githubConnections/maya")));
  });
});
