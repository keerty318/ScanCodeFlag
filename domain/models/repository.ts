import { z } from "zod";
import {
  branchSchema,
  docIdSchema,
  nullableTimestampSchema,
  orgOwnedSchema,
} from "@/domain/models/common";

/**
 * `demo` is legacy: the simulated repository of the removed demo mode. Kept so
 * existing records still parse; such repositories are hidden and never scanned
 * (domain/legacy/demo-records.ts), and new ones can't be created.
 */
export const REPOSITORY_PROVIDERS = ["github", "gitlab", "bitbucket", "other", "demo"] as const;
export const REPOSITORY_STATUSES = ["active", "archived", "disconnected"] as const;
export const REPOSITORY_VISIBILITIES = ["public", "private", "internal"] as const;

const ownerOrName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, "Use letters, digits, '.', '_' or '-'");

/** organizations/{organizationId}/repositories/{repositoryId} */
export const repositorySchema = orgOwnedSchema.extend({
  provider: z.enum(REPOSITORY_PROVIDERS),
  owner: ownerOrName,
  name: ownerOrName,
  /** `owner/name`, denormalized for display and search. */
  fullName: z.string().min(3).max(201),
  url: z.url().nullable().default(null),
  /** Provider's own id, e.g. GitHub repository id. */
  externalId: z.string().max(100).nullable().default(null),
  defaultBranch: branchSchema,
  /** Branches analysed in addition to the default branch. */
  trackedBranches: z.array(branchSchema).max(20).default([]),
  visibility: z.enum(REPOSITORY_VISIBILITIES),
  status: z.enum(REPOSITORY_STATUSES),
  /** Primary language (largest share). */
  language: z.string().max(50).nullable().default(null),
  /** Bytes per language as reported by the provider. */
  languages: z.record(z.string().max(50), z.number().int().min(0)).default({}),
  lastScanId: docIdSchema.nullable().default(null),
  lastScanAt: nullableTimestampSchema,
  /** Denormalized counters maintained by services in the same write. */
  flagCount: z.number().int().min(0).default(0),
  openFindingCount: z.number().int().min(0).default(0),
  createdBy: z.string().min(1),
  /** Firebase UID of whoever last connected (or reconnected) the repository; null for older records. */
  connectedBy: z.string().min(1).nullable().default(null),
  connectedAt: nullableTimestampSchema,
  /** Legacy: marks the removed demo mode's simulated repository (hidden everywhere). */
  demo: z.boolean().default(false),
  /** Legacy (removed demo mode): simulated pull requests. Read only so old records parse. */
  simulation: z
    .object({
      pulls: z
        .array(
          z.object({
            number: z.number().int().min(1),
            state: z.enum(["open", "closed", "merged"]),
            title: z.string().max(200),
            head: branchSchema,
            base: branchSchema,
            draft: z.boolean(),
            commitSha: z.string().max(64).nullable(),
            files: z.array(z.string().max(500)).max(100),
          }),
        )
        .max(100),
      /** Simulated branch heads (cleanup branch → last simulated commit). */
      heads: z.record(z.string().max(255), z.string().max(64)).default({}),
    })
    .default({ pulls: [], heads: {} }),
});
export type Repository = z.output<typeof repositorySchema>;

export const connectRepositoryInputSchema = z.object({
  provider: z.enum(REPOSITORY_PROVIDERS).refine((p) => p !== "demo", "Only real Git provider repositories can be connected."),
  owner: ownerOrName,
  name: ownerOrName,
  url: z.url().nullable().default(null),
  externalId: z.string().max(100).nullable().default(null),
  defaultBranch: branchSchema.default("main"),
  trackedBranches: z.array(branchSchema).max(20).default([]),
  visibility: z.enum(REPOSITORY_VISIBILITIES).default("private"),
  language: z.string().max(50).nullable().default(null),
  languages: z.record(z.string().max(50), z.number().int().min(0)).default({}),
});
export type ConnectRepositoryInput = z.input<typeof connectRepositoryInputSchema>;

export const updateRepositoryInputSchema = z
  .object({
    defaultBranch: branchSchema,
    trackedBranches: z.array(branchSchema).max(20),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");
export type UpdateRepositoryInput = z.input<typeof updateRepositoryInputSchema>;
