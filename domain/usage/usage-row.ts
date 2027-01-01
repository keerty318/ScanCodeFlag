import { z } from "zod";
import { docIdSchema, environmentSchema } from "@/domain/models/common";
import { flagKeySchema } from "@/domain/models/feature-flag";

/**
 * One usage-log record, as accepted from CSV, JSON or a
 * future API adapter. Column order here is the CSV template order.
 */
export const USAGE_COLUMNS = [
  "organizationId",
  "repositoryId",
  "flagKey",
  "timestamp",
  "environment",
  "userOrActorId",
  "enabled",
  "evaluationCount",
  "source",
  "metadata",
] as const;
export type UsageColumn = (typeof USAGE_COLUMNS)[number];

export const REQUIRED_USAGE_COLUMNS: readonly UsageColumn[] = ["flagKey", "timestamp", "environment", "enabled"];

export const MAX_METADATA_BYTES = 2048;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EARLIEST = Date.UTC(2000, 0, 1);
/** Allowed clock skew for timestamps "in the future". */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

/** true/false, 1/0, yes/no, on/off (case-insensitive), or a real boolean. */
const booleanish = z.preprocess(
  (v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v === 1 ? true : v === 0 ? false : v;
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (["true", "1", "yes", "y", "on"].includes(s)) return true;
      if (["false", "0", "no", "n", "off"].includes(s)) return false;
    }
    return v;
  },
  z.boolean({ message: "Use true/false, 1/0 or yes/no." }),
);

/** ISO 8601 string, or epoch seconds/milliseconds (number or digit string). */
export function parseTimestamp(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number" || (typeof value === "string" && /^\d{9,13}$/.test(value.trim()))) {
    const n = Number(value);
    const ms = n < 1e11 ? n * 1000 : n;
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value.trim())) {
    const d = new Date(value.trim());
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const metadataValue = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

const metadataSchema = z.preprocess(
  (v) => {
    if (v === undefined || v === null || v === "") return {};
    let value = v;
    if (typeof v === "string") {
      try {
        value = JSON.parse(v);
      } catch {
        return Symbol.for("invalid-json");
      }
    }
    // JSON.parse creates own "__proto__" keys; reject them explicitly rather than relying on silent stripping.
    if (value && typeof value === "object" && [...RESERVED_KEYS].some((k) => Object.prototype.hasOwnProperty.call(value, k))) {
      return Symbol.for("reserved-key");
    }
    return value;
  },
  z
    .record(
      // Reserved names could alter object prototypes downstream (prototype pollution).
      z.string().max(64).refine((k) => !RESERVED_KEYS.has(k), "Reserved metadata key."),
      metadataValue,
      { message: "Must be a JSON object of simple values." },
    )
    .refine((m) => Object.keys(m).length <= 30, "At most 30 metadata keys.")
    .refine((m) => JSON.stringify(m).length <= MAX_METADATA_BYTES, `Metadata must be under ${MAX_METADATA_BYTES} bytes.`),
);

/** Builds the row schema for a given organization and clock. */
export function usageRowSchema(context: { organizationId: string; now: Date }) {
  const latest = context.now.getTime() + FUTURE_SKEW_MS;
  return z.object({
    organizationId: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .optional()
        .refine((v) => v === undefined || v === context.organizationId, "Belongs to a different organization."),
    ),
    /** A repository id, or `owner/name`; resolved against connected repositories later. */
    repositoryId: z.preprocess(
      emptyToUndefined,
      z.union([docIdSchema, z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)], {
        message: "Use a repository id or owner/name.",
      }).optional(),
    ),
    flagKey: z.preprocess((v) => (typeof v === "string" ? v.trim() : v), flagKeySchema),
    timestamp: z
      .unknown()
      .transform((v, ctx) => {
        const date = parseTimestamp(v);
        if (!date) {
          ctx.addIssue({ code: "custom", message: "Use ISO 8601 (2026-03-01T12:00:00Z) or epoch seconds/milliseconds." });
          return z.NEVER;
        }
        if (date.getTime() < EARLIEST) {
          ctx.addIssue({ code: "custom", message: "Timestamp is before 2000-01-01." });
          return z.NEVER;
        }
        if (date.getTime() > latest) {
          ctx.addIssue({ code: "custom", message: "Timestamp is in the future." });
          return z.NEVER;
        }
        return date;
      }),
    environment: z.preprocess((v) => (typeof v === "string" ? v.trim() : v), environmentSchema),
    userOrActorId: z.preprocess(emptyToUndefined, z.string().max(200).optional()),
    enabled: booleanish,
    evaluationCount: z.preprocess(
      (v) => (v === undefined || v === "" ? 1 : typeof v === "string" ? Number(v) : v),
      z.number({ message: "Must be a whole number." }).int("Must be a whole number.").min(1).max(1_000_000_000),
    ),
    source: z.preprocess(
      emptyToUndefined,
      z.string().max(50).regex(/^[A-Za-z0-9._:-]+$/, "Use letters, digits, '.', '_', ':' or '-'.").default("import"),
    ),
    metadata: metadataSchema,
  });
}

export type UsageRow = z.output<ReturnType<typeof usageRowSchema>>;
