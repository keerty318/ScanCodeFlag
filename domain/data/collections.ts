import type { z } from "zod";
import {
  auditLogSchema,
  commentSchema,
  featureFlagSchema,
  findingSchema,
  codeFindingSchema,
  installationClaimSchema,
  webhookDeliverySchema,
  integrationSchema,
  githubConnectionSchema,
  usageAggregateSchema,
  membershipSchema,
  patchSchema,
  pullRequestSchema,
  repositorySchema,
  scanSchema,
  settingsDocumentSchema,
  usageImportSchema,
  type SettingsDocument,
  type SettingsSection,
} from "@/domain/models";
import { collectionRef, docRef, type CollectionRef, type DocRef } from "@/domain/data/store";
import { assertSafeSegment } from "@/lib/firebase/shared/paths";

/**
 * Every organization-owned collection lives under organizations/{organizationId}.
 * This registry is the single source for collection names, schemas and paths.
 */
export const ORG_COLLECTIONS = {
  members: membershipSchema,
  repositories: repositorySchema,
  scans: scanSchema,
  flags: featureFlagSchema,
  findings: findingSchema,
  usageImports: usageImportSchema,
  pullRequests: pullRequestSchema,
  auditLogs: auditLogSchema,
  comments: commentSchema,
  integrations: integrationSchema,
  githubConnections: githubConnectionSchema,
  patches: patchSchema,
  codeFindings: codeFindingSchema,
} as const;

export type OrgCollectionName = keyof typeof ORG_COLLECTIONS | "settings" | "invitations";
export type OrgCollectionModel<N extends keyof typeof ORG_COLLECTIONS> = z.output<(typeof ORG_COLLECTIONS)[N]>;

export function orgCollectionPath(organizationId: string, name: OrgCollectionName): string {
  return `organizations/${assertSafeSegment(organizationId, "organizationId")}/${name}`;
}

export function orgCollection<N extends keyof typeof ORG_COLLECTIONS>(
  organizationId: string,
  name: N,
): CollectionRef<OrgCollectionModel<N>> {
  // Indexing ORG_COLLECTIONS by a generic key widens to a union; the registry guarantees the pairing.
  const schema = ORG_COLLECTIONS[name] as unknown as z.ZodType<OrgCollectionModel<N>, unknown>;
  return collectionRef(orgCollectionPath(organizationId, name), schema);
}

export function orgDoc<N extends keyof typeof ORG_COLLECTIONS>(
  organizationId: string,
  name: N,
  id: string,
): DocRef<OrgCollectionModel<N>> {
  return docRef(orgCollection(organizationId, name), assertSafeSegment(id, "id"));
}

export function settingsDoc<S extends SettingsSection>(
  organizationId: string,
  section: S,
): DocRef<SettingsDocument<S>> {
  const collection = collectionRef(
    orgCollectionPath(organizationId, "settings"),
    settingsDocumentSchema(section),
  ) as CollectionRef<SettingsDocument<S>>;
  return docRef(collection, section);
}

/** Top-level, server-only: githubInstallations/{installationId} → owning organization. */
export function installationClaimDoc(installationId: string) {
  return docRef(collectionRef("githubInstallations", installationClaimSchema), assertSafeSegment(installationId, "installationId"));
}

/** Top-level, server-only: githubWebhookDeliveries/{deliveryId} (processed deliveries, for de-duplication). */
export function webhookDeliveryDoc(deliveryId: string) {
  return docRef(collectionRef("githubWebhookDeliveries", webhookDeliverySchema), assertSafeSegment(deliveryId, "deliveryId"));
}

/** organizations/{organizationId}/usageImports/{importId}/aggregates (server-written). */
export function usageAggregatesCollection(organizationId: string, importId: string) {
  return collectionRef(
    `${orgCollectionPath(organizationId, "usageImports")}/${assertSafeSegment(importId, "importId")}/aggregates`,
    usageAggregateSchema,
  );
}
