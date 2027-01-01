import type { z } from "zod";
import type { Snapshot } from "@/domain/data/store";
import type { MembersRepository } from "@/domain/data/repositories";
import type { ReadOps } from "@/domain/data/store";
import type { Membership } from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import type { Actor } from "@/domain/organizations/types";
import { hasPermission, type Permission } from "@/domain/rbac/roles";
import { canTransition, type TransitionMap } from "@/domain/models";

export type { Actor };

/**
 * Loads the actor's membership (inside a transaction when `reader` is one) and
 * checks the permission. Services call this for every mutation; the role
 * stored in Firestore is the only source of truth.
 */
export async function authorize(
  members: MembersRepository,
  organizationId: string,
  actor: Actor,
  permission: Permission,
  reader?: ReadOps,
): Promise<Snapshot<Membership>> {
  const membership = await members.get(organizationId, actor.uid, reader);
  if (!membership) throw new ServiceError("permission-denied", "You are not a member of this organization.");
  if (!hasPermission(membership.data.role, permission)) {
    throw new ServiceError("permission-denied", "Your role does not allow this action.");
  }
  return membership;
}

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ServiceError("invalid-argument", result.error.issues[0]?.message ?? "Invalid input.");
  }
  return result.data;
}

export function assertTransition<S extends string>(map: TransitionMap<S>, from: S, to: S, entity: string): void {
  if (!canTransition(map, from, to)) {
    throw new ServiceError("conflict", `Cannot move ${entity} from "${from}" to "${to}".`);
  }
}

export function notFound(entity: string): never {
  throw new ServiceError("not-found", `${entity} not found.`);
}
