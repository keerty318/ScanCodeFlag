import { z } from "zod";
import { organizationIdSchema, orgOwnedSchema, timestampSchema } from "@/domain/models/common";
import { REPOSITORY_PROVIDERS } from "@/domain/models/repository";

/** A GitHub user as returned by GET /user for the authorizing user's token. No token is kept. */
export const githubIdentitySchema = z.object({
  githubUserId: z.string().regex(/^\d{1,20}$/),
  githubLogin: z.string().min(1).max(100),
});
export type GitHubIdentity = z.output<typeof githubIdentitySchema>;

export const INTEGRATION_STATUSES =["active", "suspended", "removed"] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

/**
 * organizations/{organizationId}/integrations/{provider}
 *
 * Only non-secret metadata is stored. For GitHub this is the App installation
 * id; access tokens are minted on demand from the App's private key (server
 * env / Secret Manager), cached in memory for <1h, and never persisted.
 */
export const integrationSchema = orgOwnedSchema.extend({
  provider: z.enum(REPOSITORY_PROVIDERS),
  installationId: z.string().regex(/^\d{1,20}$/),
  accountLogin: z.string().min(1).max(100),
  accountType: z.enum(["User", "Organization"]),
  repositorySelection: z.enum(["all", "selected"]),
  status: z.enum(INTEGRATION_STATUSES),
  /** ScanCodeFlag user (uid) who linked the installation. */
  connectedBy: z.string().min(1),
  /**
   * GitHub user who completed the authorization, as verified with GitHub. This
   * is a person; `accountLogin` is the account (user or organization) the App
   * is installed on, which can differ. Null for records linked before it was stored.
   */
  authorizedBy: githubIdentitySchema.nullable().default(null),
});
export type Integration = z.output<typeof integrationSchema>;

export const GITHUB_CONNECTION_STATUSES = ["connected", "disconnected", "revoked"] as const;
export type GitHubConnectionStatus = (typeof GITHUB_CONNECTION_STATUSES)[number];

/**
 * organizations/{organizationId}/githubConnections/{uid} (server-written)
 *
 * One person's GitHub account in one organization, as verified by GitHub
 * (GET /user with that person's own authorization). Identity only: no token,
 * code or secret is ever stored. A GitHub account is connected by at most one
 * member of an organization. Repositories are imported with this person's own
 * GitHub access, through the organization's App installation.
 */
export const githubConnectionSchema = orgOwnedSchema.extend({
  uid: z.string().min(1).max(128),
  githubUserId: z.string().regex(/^\d{1,20}$/),
  githubLogin: z.string().min(1).max(100),
  /** The organization's installation the account was verified against. */
  installationId: z.string().regex(/^\d{1,20}$/),
  status: z.enum(GITHUB_CONNECTION_STATUSES),
  lastVerifiedAt: timestampSchema,
  /** Disconnected by the person, or found revoked on GitHub. */
  endedAt: timestampSchema.nullable().default(null),
});
export type GitHubConnection = z.output<typeof githubConnectionSchema>;

/**
 * githubInstallations/{installationId} (top-level, server-only): claims an
 * installation for exactly one organization so it can't be linked twice.
 */
export const installationClaimSchema = z.object({
  organizationId: organizationIdSchema,
  provider: z.enum(REPOSITORY_PROVIDERS),
  claimedBy: z.string().min(1),
  createdAt: timestampSchema,
});
export type InstallationClaim = z.output<typeof installationClaimSchema>;

/**
 * githubWebhookDeliveries/{deliveryId} (top-level, server-only): a webhook
 * delivery that was processed, so redeliveries are skipped.
 */
export const webhookDeliverySchema = z.object({
  event: z.string().max(60),
  action: z.string().max(60).nullable(),
  organizationId: organizationIdSchema.nullable(),
  processedAt: timestampSchema,
});
export type WebhookDelivery = z.output<typeof webhookDeliverySchema>;
