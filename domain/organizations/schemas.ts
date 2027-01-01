import { z } from "zod";
import { roleSchema } from "@/domain/models";

/** Input schemas shared by forms (client) and Server Actions (server). */

export const organizationNameSchema = z
  .string()
  .trim()
  .min(2, "Use at least 2 characters.")
  .max(100, "Use at most 100 characters.");

export const createOrganizationSchema = z.object({ name: organizationNameSchema });
export type CreateOrganizationInput = z.input<typeof createOrganizationSchema>;

export const updateOrganizationSchema = z.object({
  orgId: z.string().min(1),
  name: organizationNameSchema,
});

export const createInvitationSchema = z.object({
  orgId: z.string().min(1),
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.")),
  role: roleSchema,
});
export type CreateInvitationInput = z.input<typeof createInvitationSchema>;

export const acceptInvitationSchema = z.object({
  code: z.string().trim().min(1, "Paste your invitation link or code."),
});

export const changeRoleSchema = z.object({
  orgId: z.string().min(1),
  uid: z.string().min(1),
  role: roleSchema,
});

export const memberTargetSchema = z.object({
  orgId: z.string().min(1),
  uid: z.string().min(1),
});

export const invitationTargetSchema = z.object({
  orgId: z.string().min(1),
  inviteId: z.string().regex(/^[a-f0-9]{64}$/),
});

/** URL-friendly slug for display; not used as an identifier. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug.length >= 2 ? slug : "org";
}
