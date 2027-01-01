import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";
import { getBytes, ref, uploadBytes } from "firebase/storage";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

let env: RulesTestEnvironment;

const json = (bytes = 16) => new Uint8Array(bytes);

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-feature-flags",
    firestore: { rules: readFileSync("firebase/firestore.rules", "utf8") },
    storage: { rules: readFileSync("firebase/storage.rules", "utf8") },
  });
});

afterAll(async () => {
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "organizations/orgA/members/dev"), { uid: "dev", role: "maintainer" });
    await setDoc(doc(db, "organizations/orgA/members/viewer"), { uid: "viewer", role: "viewer" });
    await uploadBytes(ref(ctx.storage(), "organizations/orgA/imports/existing.json"), json(), {
      contentType: "application/json",
    });
  });
});

describe("storage rules", () => {
  it("lets no client upload usage logs (they're processed in memory on the server)", async () => {
    for (const uid of ["dev", "viewer", "mallory"]) {
      const storage = env.authenticatedContext(uid).storage();
      await assertFails(uploadBytes(ref(storage, "organizations/orgA/imports/flags.json"), json(), { contentType: "application/json" }));
      await assertFails(uploadBytes(ref(storage, "organizations/orgA/imports/imp_123.csv"), json(), { contentType: "text/csv" }));
    }
    await assertFails(
      uploadBytes(ref(env.unauthenticatedContext().storage(), "organizations/orgA/imports/x.csv"), json(), { contentType: "text/csv" }),
    );
  });

  it("never lets clients read raw uploads back (they may contain actor ids; only the server processes them)", async () => {
    for (const uid of ["dev", "viewer", "mallory"]) {
      await assertFails(getBytes(ref(env.authenticatedContext(uid).storage(), "organizations/orgA/imports/existing.json")));
    }
    await assertFails(getBytes(ref(env.unauthenticatedContext().storage(), "organizations/orgA/imports/existing.json")));
  });

  it("denies everything outside the declared paths", async () => {
    const dev = env.authenticatedContext("dev").storage();
    await assertFails(uploadBytes(ref(dev, "organizations/orgA/other/x.json"), json(), { contentType: "application/json" }));
    await assertFails(uploadBytes(ref(dev, "organizations/orgA/imports/../patches/p.json"), json(), { contentType: "application/json" }));
    await assertFails(uploadBytes(ref(dev, "public/x.json"), json(), { contentType: "application/json" }));
    await assertFails(getBytes(ref(dev, "organizations/orgB/imports/existing.json")));
  });

  it("lets members read their organization's scan reports, and nobody else", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), "organizations/orgA/reports/scan-s1.csv"), json(), { contentType: "text/csv" });
    });
    await assertSucceeds(getBytes(ref(env.authenticatedContext("viewer").storage(), "organizations/orgA/reports/scan-s1.csv")));
    await assertSucceeds(getBytes(ref(env.authenticatedContext("dev").storage(), "organizations/orgA/reports/scan-s1.csv")));
    await assertFails(getBytes(ref(env.authenticatedContext("stranger").storage(), "organizations/orgA/reports/scan-s1.csv")));
    await assertFails(getBytes(ref(env.unauthenticatedContext().storage(), "organizations/orgA/reports/scan-s1.csv")));
  });

  it("keeps reports server-written", async () => {
    const dev = env.authenticatedContext("dev").storage();
    await assertFails(
      uploadBytes(ref(dev, "organizations/orgA/reports/r.json"), json(), { contentType: "application/json" }),
    );
  });

  it("keeps patch artifacts unreadable and unwritable by every client", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), "organizations/orgA/patches/p1.json"), json(), { contentType: "application/json" });
    });
    for (const uid of ["dev", "viewer", "mallory"]) {
      const storage = env.authenticatedContext(uid).storage();
      await assertFails(getBytes(ref(storage, "organizations/orgA/patches/p1.json")));
      await assertFails(uploadBytes(ref(storage, "organizations/orgA/patches/p2.json"), json(), { contentType: "application/json" }));
    }
  });

  it("lets users manage only their own avatar", async () => {
    const png = { contentType: "image/png" };
    await assertSucceeds(uploadBytes(ref(env.authenticatedContext("dev").storage(), "users/dev/avatar"), json(), png));
    await assertFails(uploadBytes(ref(env.authenticatedContext("dev").storage(), "users/viewer/avatar"), json(), png));
    await assertFails(uploadBytes(ref(env.unauthenticatedContext().storage(), "users/dev/avatar"), json(), png));
  });
});
