import { orgDoc } from "@/domain/data/collections";
import { repositoryIdFor } from "@/domain/data/ids";
import type { Actor } from "@/domain/organizations/types";
import type { Role } from "@/domain/rbac/roles";
import { createDomainServices } from "@/domain/services";
import { MemoryDataStore } from "./memory-data-store";

export const ORG = "orgA";
export const OTHER_ORG = "orgB";

export const actors = {
  admin: { uid: "admin", email: "admin@acme.dev", displayName: "Ada Admin" },
  maintainer: { uid: "maint", email: "maint@acme.dev", displayName: "Max Maintainer" },
  maintainer2: { uid: "maint2", email: "maint2@acme.dev", displayName: "Mia Maintainer" },
  viewer: { uid: "viewer", email: "viewer@acme.dev", displayName: "Vic Viewer" },
  outsider: { uid: "outsider", email: "out@evil.dev", displayName: "Oscar Outsider" },
} satisfies Record<string, Actor>;

/** Fresh store + services with members of ORG; the outsider is admin of OTHER_ORG. */
export function setup(now = () => new Date("2026-03-01T12:00:00Z")) {
  const store = new MemoryDataStore(now);
  const services = createDomainServices(store);
  const addMember = (org: string, actor: Actor, role: Role) =>
    store.docs.set(orgDoc(org, "members", actor.uid).path, {
      organizationId: org,
      uid: actor.uid,
      role,
      email: actor.email,
      displayName: actor.displayName,
      joinedAt: now(),
      invitedBy: null,
    });
  addMember(ORG, actors.admin, "admin");
  addMember(ORG, actors.maintainer, "maintainer");
  addMember(ORG, actors.maintainer2, "maintainer");
  addMember(ORG, actors.viewer, "viewer");
  addMember(OTHER_ORG, actors.outsider, "admin");
  return { store, services, now };
}

export async function connectRepo(services: ReturnType<typeof setup>["services"], name = "web") {
  await services.repositories.connect(actors.admin, ORG, {
    provider: "github",
    owner: "acme",
    name,
    defaultBranch: "main",
    trackedBranches: ["develop"],
  });
  return repositoryIdFor("github", "acme", name);
}
