import { z } from "zod";
import { ROLES } from "@/domain/rbac/roles";
import { organizationIdSchema, timestampSchema } from "@/domain/models/common";

/** users/{uid} — profile (top-level, not organization-owned). */
export const userProfileSchema = z.object({
  uid: z.string().min(1),
  email: z.email().nullable(),
  displayName: z.string().max(120).nullable(),
  photoURL: z.url().nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type UserProfile = z.output<typeof userProfileSchema>;

/** organizations/{organizationId} */
export const organizationSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().regex(/^[a-z0-9-]{2,48}$/),
  createdBy: z.string().min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Organization = z.output<typeof organizationSchema>;

export const roleSchema = z.enum(ROLES);

/** organizations/{organizationId}/members/{uid} */
export const membershipSchema = z.object({
  organizationId: organizationIdSchema,
  uid: z.string().min(1),
  role: roleSchema,
  email: z.email().nullable(),
  displayName: z.string().nullable(),
  joinedAt: timestampSchema,
  /** uid of the admin who invited this member; null for the organization creator. */
  invitedBy: z.string().nullable().default(null),
});
export type Membership = z.output<typeof membershipSchema>;

export const INVITATION_STATUSES = ["pending", "accepted", "revoked"] as const;

/**
 * organizations/{organizationId}/invitations/{inviteId}. The document id is
 * the SHA-256 of the secret invite token, so the token itself is never stored.
 */
export const invitationSchema = z.object({
  organizationId: organizationIdSchema,
  email: z.email(),
  role: roleSchema,
  status: z.enum(INVITATION_STATUSES),
  createdBy: z.string().min(1),
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  acceptedBy: z.string().nullable().default(null),
});
export type Invitation = z.output<typeof invitationSchema>;


