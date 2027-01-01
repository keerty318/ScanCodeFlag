import "server-only";
import { REASONING_EFFORTS } from "@/domain/ai/providers";
import { z } from "zod";

/**
 * Server-only environment. Importing this module from a Client Component
 * fails the build (via "server-only"), so secrets cannot leak to the browser.
 * Integrations are optional at boot; each feature validates what it needs.
 */
const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

/** Minimal shape of a Google service-account key; extra fields are ignored. */
export const serviceAccountSchema = z
  .object({
    project_id: z.string().min(1),
    client_email: z.email(),
    private_key: z.string().includes("PRIVATE KEY"),
  })
  .transform((sa) => ({
    projectId: sa.project_id,
    clientEmail: sa.client_email,
    // Keys pasted into single-line env vars carry literal "\n" sequences.
    privateKey: sa.private_key.replace(/\\n/g, "\n"),
  }));

export type ServiceAccount = z.output<typeof serviceAccountSchema>;

/**
 * Accepts the service-account JSON either raw or base64-encoded (safer for
 * hosting dashboards that mangle newlines and quotes).
 */
export function parseServiceAccount(value: string): ServiceAccount {
  const text = value.trimStart().startsWith("{")
    ? value
    : Buffer.from(value, "base64").toString("utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY is not valid JSON or base64-encoded JSON");
  }
  const result = serviceAccountSchema.safeParse(json);
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`FIREBASE_SERVICE_ACCOUNT_KEY is missing required fields: ${fields}`);
  }
  return result.data;
}

const DAY_SECONDS = 60 * 60 * 24;

export const serverEnvSchema = z.object({
  // --- Firebase Admin ---
  /** Service-account JSON (raw or base64). Omit to use Application Default Credentials. */
  FIREBASE_SERVICE_ACCOUNT_KEY: optionalString,
  /** Falls back to NEXT_PUBLIC_FIREBASE_PROJECT_ID. */
  FIREBASE_PROJECT_ID: optionalString,
  FIREBASE_STORAGE_BUCKET: optionalString,
  /**
   * Optional report cache. "none" (default; works on the Firebase Spark plan):
   * CSV reports are generated on download and nothing uses Cloud Storage.
   * "firebase": generated reports are also cached in the Storage bucket.
   */
  REPORT_STORAGE: z.enum(["none", "firebase"]).default("none"),
  // Set automatically by `firebase emulators:exec`; the Admin SDK reads them directly.
  FIREBASE_AUTH_EMULATOR_HOST: optionalString,
  FIRESTORE_EMULATOR_HOST: optionalString,
  FIREBASE_STORAGE_EMULATOR_HOST: optionalString,

  // --- Sessions ---
  /** Session cookie lifetime in seconds. Firebase allows 5 minutes to 14 days. */
  SESSION_COOKIE_MAX_AGE: z.coerce
    .number()
    .int()
    .min(300)
    .max(14 * DAY_SECONDS)
    .default(5 * DAY_SECONDS),

  /**
   * Require a valid Firebase App Check token on sign-in (X-Firebase-AppCheck).
   * Enable once NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY is configured.
   */
  APP_CHECK_ENFORCE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** Public URL of this app, used for links in pull request bodies (e.g. https://flags.example.com). */
  APP_URL: optionalString.pipe(z.url().optional()),

  // --- Integrations (validated by their features) ---
  AI_PROVIDER_BASE_URL: optionalString.pipe(z.url().optional()),
  AI_PROVIDER_API_KEY: optionalString,
  AI_PROVIDER_MODEL: optionalString,
  /** Optional `reasoning_effort` (none|low|medium|high); e.g. none keeps Gemini 2.5 Flash from spending the output budget on thinking. */
  AI_PROVIDER_REASONING_EFFORT: optionalString.pipe(z.enum(REASONING_EFFORTS).optional()),
  /** Per-attempt AI request timeout. */
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
  /** Attempts per flag including the first (exponential backoff between them). */
  AI_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  /** Largest estimated request (input tokens) sent to the provider; larger ones fail without a call. */
  AI_MAX_INPUT_TOKENS: z.coerce.number().int().min(1000).max(200_000).default(8_000),
  /** Tokens (input + output, as reported by the provider) one scan may spend on AI. */
  AI_MAX_TOKENS_PER_SCAN: z.coerce.number().int().min(10_000).max(10_000_000).default(250_000),
  // GitHub App (see docs/github-setup.md). All optional, and deliberately NOT
  // format-checked here: a mistyped GitHub value must disable only the GitHub
  // integration (reported on the Repositories page), not every server request.
  // lib/integrations/github/config.ts validates them.
  GITHUB_APP_ID: optionalString,
  /** PEM (literal "\n" sequences allowed) or base64-encoded PEM. */
  GITHUB_APP_PRIVATE_KEY: optionalString,
  GITHUB_APP_SLUG: optionalString,
  GITHUB_APP_CLIENT_ID: optionalString,
  GITHUB_APP_CLIENT_SECRET: optionalString,
  /** ≥32 random characters; signs the install-flow state parameter. */
  GITHUB_STATE_SECRET: optionalString,
  /** Webhook secret configured on the GitHub App (≥20 chars). Webhooks are refused without a valid one. */
  GITHUB_WEBHOOK_SECRET: optionalString,
  /** GitHub Enterprise Server API base, e.g. https://ghe.example.com/api/v3 */
  GITHUB_API_URL: optionalString,
  GITHUB_WEB_URL: optionalString,

  // --- Scan queue (see docs/scans.md) ---
  /** "inline": run steps in-process after the response (local/self-hosted). "cloud-tasks": Google Cloud Tasks. */
  SCAN_QUEUE_DRIVER: z.enum(["inline", "cloud-tasks"]).default("inline"),
  CLOUD_TASKS_LOCATION: optionalString,
  CLOUD_TASKS_QUEUE: optionalString,
  /** Public URL of /api/internal/scans/worker, called by Cloud Tasks. */
  SCAN_WORKER_URL: optionalString.pipe(z.url().optional()),
  /** ≥32 random chars; Cloud Tasks sends it in X-Scan-Worker-Secret. */
  SCAN_WORKER_SECRET: optionalString.pipe(z.string().min(32).optional()),

  NEXT_PUBLIC_FIREBASE_PROJECT_ID: optionalString,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: optionalString,
  /** Read here only to check that the browser and the server target the same backend. */
  NEXT_PUBLIC_USE_FIREBASE_EMULATORS: z
    .enum(["true", "false", ""])
    .optional()
    .transform((v) => v === "true"),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

export function parseServerEnv(raw: Record<string, string | undefined>): ServerEnv {
  const result = serverEnvSchema.safeParse(raw);
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid server environment variables: ${fields}. See .env.example.`);
  }
  return result.data;
}

const SERVER_ENV_KEYS = Object.keys(serverEnvSchema.shape) as (keyof typeof serverEnvSchema.shape)[];
let cached: { signature: string; env: ServerEnv } | undefined;

/**
 * Parsed server environment, re-parsed whenever one of its variables changes
 * in process.env (e.g. `next dev` reloading an edited .env.local), so a
 * rotated key or secret takes effect without a restart. Kept in memory only.
 */
export function getServerEnv(): ServerEnv {
  const signature = SERVER_ENV_KEYS.map((k) => process.env[k] ?? "\u0000").join("\u0001");
  if (cached?.signature !== signature) cached = { signature, env: parseServerEnv(process.env) };
  return cached.env;
}

export function usingFirebaseEmulators(env: ServerEnv = getServerEnv()): boolean {
  return Boolean(env.FIREBASE_AUTH_EMULATOR_HOST || env.FIRESTORE_EMULATOR_HOST);
}
