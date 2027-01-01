import { z } from "zod";

/**
 * Building blocks shared by every Firestore model. Schemas describe documents
 * as *read* from Firestore; they are SDK-agnostic so the browser SDK, the
 * Admin SDK and the in-memory test store all parse through the same code.
 */

interface TimestampLike {
  toDate(): Date;
}

function isTimestampLike(v: unknown): v is TimestampLike {
  return typeof v === "object" && v !== null && typeof (v as TimestampLike).toDate === "function";
}

/** Accepts client/Admin `Timestamp` (anything with `toDate()`) or a `Date`; yields a `Date`. */
export const timestampSchema = z
  .custom<TimestampLike | Date>((v) => v instanceof Date || isTimestampLike(v), {
    message: "Expected a Firestore Timestamp",
  })
  .transform((v) => (v instanceof Date ? v : v.toDate()));

export const nullableTimestampSchema = timestampSchema.nullable().default(null);

/** Firestore document id: safe for paths, no slashes. */
export const docIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "Invalid document id");

export const organizationIdSchema = docIdSchema;

export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export const riskSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof riskSchema>;

/** 0–100 priority/confidence score, higher = more urgent to act on. */
export const scoreSchema = z.number().min(0).max(100);

/**
 * Git's branch-name rules (git check-ref-format --branch). Slashes are allowed
 * ("feature/x"); callers put names into URLs segment by segment (encodePath),
 * never with encodeURIComponent on the whole name.
 */
export function isValidBranchName(name: string): boolean {
  if (name.length < 1 || name.length > 255 || name === "@") return false;
  // Control characters, space, DEL and ~ ^ : ? * [ \ are never allowed.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.startsWith("-")) return false;
  return name.split("/").every((segment) => !segment.startsWith(".") && !segment.endsWith(".lock"));
}

export const branchSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(isValidBranchName, "Invalid branch name");

export const environmentSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, "Use letters, digits, '.', '_' or '-'");

export const tagSchema = z.string().trim().min(1).max(40);

export const errorInfoSchema = z.object({
  code: z.string().min(1).max(100),
  message: z.string().max(2000),
});
export type ErrorInfo = z.infer<typeof errorInfoSchema>;

/** Fields every organization-owned document carries. */
export const orgOwnedSchema = z.object({
  organizationId: organizationIdSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

/** Document data with its Firestore id attached. */
export type WithId<T> = T & { id: string };

/** Allowed state transitions, keyed by current state. */
export type TransitionMap<S extends string> = Record<S, readonly S[]>;

export function canTransition<S extends string>(map: TransitionMap<S>, from: S, to: S): boolean {
  return map[from].includes(to);
}
