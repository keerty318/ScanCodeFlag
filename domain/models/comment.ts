import { z } from "zod";
import { docIdSchema, nullableTimestampSchema, orgOwnedSchema } from "@/domain/models/common";

export const COMMENT_TARGET_TYPES = ["finding", "flag", "pullRequest", "scan"] as const;
export type CommentTargetType = (typeof COMMENT_TARGET_TYPES)[number];

export const COMMENT_MAX_LENGTH = 5000;

/** organizations/{organizationId}/comments/{commentId} */
export const commentSchema = orgOwnedSchema.extend({
  targetType: z.enum(COMMENT_TARGET_TYPES),
  targetId: docIdSchema,
  authorUid: z.string().min(1),
  authorName: z.string().max(120).nullable().default(null),
  body: z.string().min(1).max(COMMENT_MAX_LENGTH),
  editedAt: nullableTimestampSchema,
});
export type Comment = z.output<typeof commentSchema>;

export const commentBodySchema = z
  .string()
  .trim()
  .min(1, "Write a comment.")
  .max(COMMENT_MAX_LENGTH, `Keep comments under ${COMMENT_MAX_LENGTH} characters.`);

export const addCommentInputSchema = z.object({
  targetType: z.enum(COMMENT_TARGET_TYPES),
  targetId: docIdSchema,
  body: commentBodySchema,
});
export type AddCommentInput = z.input<typeof addCommentInputSchema>;
