import { z } from "zod";
import {
  branchSchema,
  docIdSchema,
  environmentSchema,
  nullableTimestampSchema,
  orgOwnedSchema,
  riskSchema,
  scoreSchema,
  tagSchema,
  timestampSchema,
} from "@/domain/models/common";

/** Health classifications (same vocabulary as findings; kept here to avoid a model import cycle). */
export const HEALTH_CLASSIFICATIONS = ["active", "possibly_stale", "abandoned", "unused", "high_risk", "unknown"] as const;

/** What kind of flag this is (drives expected lifetime and cleanup policy). */
export const FLAG_CLASSIFICATIONS = [
  "release",
  "experiment",
  "operational",
  "permission",
  "kill_switch",
  "unknown",
] as const;
export type FlagClassification = (typeof FLAG_CLASSIFICATIONS)[number];

export const FLAG_STATUSES = ["active", "stale", "pending_removal", "removed", "archived"] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];

export const FLAG_SOURCES = ["scan", "import", "manual"] as const;

/** Flag keys as written in code / flag providers, e.g. `checkout.new-flow`. */
export const flagKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:/-]+$/, "Use letters, digits, '.', '_', ':', '/' or '-'");

export const flagOwnerSchema = z.object({
  uid: z.string().min(1).nullable().default(null),
  email: z.email().nullable().default(null),
  team: z.string().max(80).nullable().default(null),
});

/** organizations/{organizationId}/flags/{flagId} — id derived from the key (see flagIdForKey). */
export const featureFlagSchema = orgOwnedSchema.extend({
  key: flagKeySchema,
  name: z.string().max(200),
  description: z.string().max(2000).default(""),
  classification: z.enum(FLAG_CLASSIFICATIONS),
  status: z.enum(FLAG_STATUSES),
  risk: riskSchema,
  /** Cleanup priority 0–100 from deterministic analysis. */
  score: scoreSchema,
  source: z.enum(FLAG_SOURCES),
  /** Array fields support `array-contains` queries (indexed). */
  repositoryIds: z.array(docIdSchema).max(100).default([]),
  branches: z.array(branchSchema).max(100).default([]),
  environments: z.array(environmentSchema).max(50).default([]),
  tags: z.array(tagSchema).max(20).default([]),
  owner: flagOwnerSchema.nullable().default(null),
  referenceCount: z.number().int().min(0).default(0),
  /** Last evaluation seen in imported usage data. */
  lastUsageDate: nullableTimestampSchema,
  /** Last time a scan saw the flag in code. */
  lastSeenAt: nullableTimestampSchema,
  firstSeenAt: timestampSchema,
  /** Latest deterministic health (written by scans; last analysed repository wins). */
  healthClassification: z.enum(HEALTH_CLASSIFICATIONS).default("unknown"),
  confidence: z.number().min(0).max(1).default(0),
  languages: z.array(z.string().max(20)).max(20).default([]),
  detectionMethods: z.array(z.string().max(100)).max(20).default([]),
  evaluationCount: z.number().int().min(0).default(0),
  lastScanId: docIdSchema.nullable().default(null),
  lastAnalyzedAt: nullableTimestampSchema,
});
export type FeatureFlag = z.output<typeof featureFlagSchema>;

/** Fields maintainers may curate; mirrored by firestore.rules. */
export const FLAG_CURATED_FIELDS = ["name", "description", "tags", "owner", "classification"] as const;

export const curateFlagInputSchema = z
  .object({
    name: z.string().trim().max(200),
    description: z.string().trim().max(2000),
    tags: z.array(tagSchema).max(20),
    owner: flagOwnerSchema.nullable(),
    classification: z.enum(FLAG_CLASSIFICATIONS),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");
export type CurateFlagInput = z.input<typeof curateFlagInputSchema>;

/** A flag observation produced by a scan or import (consumed in later phases). */
export const flagObservationSchema = z.object({
  key: flagKeySchema,
  repositoryId: docIdSchema.optional(),
  branch: branchSchema.optional(),
  environment: environmentSchema.optional(),
  referenceCount: z.number().int().min(0).default(0),
  lastUsageDate: z.date().nullable().default(null),
  source: z.enum(FLAG_SOURCES),
});
export type FlagObservation = z.input<typeof flagObservationSchema>;
