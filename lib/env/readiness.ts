import "server-only";
import { AI_ENV } from "@/domain/ai/setup";
import { baseUrlProblem, defaultModelFor, keyEndpointMismatch, PROVIDER_LABELS, providerFamily, resolveAiBaseUrl } from "@/domain/ai/providers";
import { clientEnvSchema } from "@/lib/env/client";
import { parseServiceAccount, serverEnvSchema, type ServerEnv } from "@/lib/env/server";
import { resolveGitHubConfig, webhookSecret } from "@/lib/integrations/github/config";

/**
 * Environment readiness, reported by variable NAME only. No value of any
 * variable is ever copied into a message (tests/unit/env-readiness.test.ts
 * feeds secrets through every check and asserts none comes back).
 */

export type CheckStatus = "ok" | "missing" | "invalid" | "warning" | "info";

export interface ReadinessCheck {
  area: string;
  variables: string[];
  status: CheckStatus;
  message: string;
  /** A missing/invalid required check makes the environment not ready. */
  required: boolean;
}

export interface ReadinessReport {
  mode: "emulators" | "real-project";
  checks: ReadinessCheck[];
  ready: boolean;
}

export interface ReadinessProbes {
  /** Application Default Credentials exist (gcloud ADC file or GOOGLE_APPLICATION_CREDENTIALS file). */
  adcAvailable: boolean;
}

type RawEnv = Record<string, string | undefined>;

/** Zod issue codes → wording that never includes the input. */
function problemFor(code: string): string {
  if (code === "invalid_format") return "has an invalid format";
  if (code === "too_small" || code === "too_big") return "is out of the allowed range or length";
  if (code === "invalid_value") return "isn't one of the allowed values";
  return "is invalid";
}

/**
 * Parses the server environment, dropping invalid variables one by one so the
 * rest can still be assessed. Invalid ones are returned by name.
 */
function lenientServerEnv(raw: RawEnv): {
  env: ServerEnv;
  invalid: { variable: string; problem: string }[];
} {
  const working = { ...raw };
  const invalid: { variable: string; problem: string }[] = [];
  for (let i = 0; i < 50; i++) {
    const result = serverEnvSchema.safeParse(working);
    if (result.success) return { env: result.data, invalid };
    for (const issue of result.error.issues) {
      const variable = String(issue.path[0] ?? "");
      if (!variable || !(variable in working)) continue;
      invalid.push({ variable, problem: problemFor(issue.code) });
      delete working[variable];
    }
  }
  throw new Error("The server environment could not be assessed.");
}

const present = (v: string | undefined) => Boolean(v && v.trim());

export function assessEnvironment(raw: RawEnv, probes: ReadinessProbes): ReadinessReport {
  const checks: ReadinessCheck[] = [];
  const add = (
    area: string,
    variables: string[],
    status: CheckStatus,
    message: string,
    required = false,
  ) => checks.push({ area, variables, status, message, required });

  const { env, invalid } = lenientServerEnv(raw);
  for (const i of invalid)
    add(
      "Server environment",
      [i.variable],
      "invalid",
      `${i.variable} ${i.problem}. See .env.example.`,
      true,
    );

  // ---- Firebase (browser config) ----
  const clientVars = Object.keys(clientEnvSchema.shape) as (keyof typeof clientEnvSchema.shape)[];
  const requiredClient = clientVars.filter(
    (k) => !clientEnvSchema.shape[k].safeParse(undefined).success,
  );
  const missingClient = requiredClient.filter((k) => !present(raw[k]));
  if (missingClient.length)
    add(
      "Firebase client",
      missingClient,
      "missing",
      `Set ${missingClient.join(", ")} (Firebase console → Project settings → Your apps).`,
      true,
    );
  else add("Firebase client", requiredClient, "ok", "Public Firebase web config is present.");

  // ---- Firebase Admin (server) ----
  const emulatorFlag = env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS;
  const hosts = [
    "FIREBASE_AUTH_EMULATOR_HOST",
    "FIRESTORE_EMULATOR_HOST",
    "FIREBASE_STORAGE_EMULATOR_HOST",
  ] as const;
  const hostsSet = hosts.filter((h) => present(raw[h]));
  const mode: ReadinessReport["mode"] =
    emulatorFlag || hostsSet.length ? "emulators" : "real-project";
  if (hostsSet.length && hostsSet.length < hosts.length) {
    add(
      "Firebase Admin",
      [...hosts],
      "invalid",
      `Partial emulator setup: ${hostsSet.join(", ")} set but ${hosts.filter((h) => !hostsSet.includes(h)).join(", ")} missing. Use npm run dev:emulators.`,
      true,
    );
  } else if (mode === "emulators") {
    add(
      "Firebase Admin",
      ["NEXT_PUBLIC_USE_FIREBASE_EMULATORS", ...hosts],
      "info",
      hostsSet.length
        ? "Emulator mode: the Admin SDK talks to the local emulators and needs no credentials."
        : "Emulator mode: start the app with npm run dev:emulators (it sets the *_EMULATOR_HOST variables). Plain npm run dev refuses to start in this mode.",
    );
  } else if (present(raw.FIREBASE_SERVICE_ACCOUNT_KEY)) {
    try {
      const sa = parseServiceAccount(raw.FIREBASE_SERVICE_ACCOUNT_KEY!);
      const projectId = env.FIREBASE_PROJECT_ID ?? env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
      if (projectId && sa.projectId !== projectId) {
        add(
          "Firebase Admin",
          ["FIREBASE_SERVICE_ACCOUNT_KEY", "NEXT_PUBLIC_FIREBASE_PROJECT_ID"],
          "invalid",
          "FIREBASE_SERVICE_ACCOUNT_KEY belongs to a different project than the configured project ID.",
          true,
        );
      } else {
        add(
          "Firebase Admin",
          ["FIREBASE_SERVICE_ACCOUNT_KEY"],
          "ok",
          "Real project: a service-account key is configured.",
        );
      }
    } catch (error) {
      // parseServiceAccount's messages name fields only, never values.
      add(
        "Firebase Admin",
        ["FIREBASE_SERVICE_ACCOUNT_KEY"],
        "invalid",
        error instanceof Error ? error.message : "FIREBASE_SERVICE_ACCOUNT_KEY is invalid.",
        true,
      );
    }
  } else if (probes.adcAvailable) {
    add(
      "Firebase Admin",
      ["GOOGLE_APPLICATION_CREDENTIALS"],
      "ok",
      "Real project: Application Default Credentials were found.",
    );
  } else {
    add(
      "Firebase Admin",
      ["FIREBASE_SERVICE_ACCOUNT_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
      "missing",
      "Real project without Admin credentials: every server read/write will fail. Run gcloud auth application-default login, set FIREBASE_SERVICE_ACCOUNT_KEY, or use the emulators (npm run dev:emulators). See docs/firebase-setup.md.",
      true,
    );
  }
  if (mode === "real-project" && (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "").startsWith("demo-")) {
    add(
      "Firebase Admin",
      ["NEXT_PUBLIC_FIREBASE_PROJECT_ID"],
      "warning",
      'Project IDs starting with "demo-" exist only in the emulators.',
    );
  }

  // ---- GitHub App ----
  const github = resolveGitHubConfig(env);
  if (github.configured)
    add(
      "GitHub App",
      [
        "GITHUB_APP_ID",
        "GITHUB_APP_PRIVATE_KEY",
        "GITHUB_APP_SLUG",
        "GITHUB_APP_CLIENT_ID",
        "GITHUB_APP_CLIENT_SECRET",
        "GITHUB_STATE_SECRET",
      ],
      "ok",
      "GitHub App credentials are present and well-formed.",
    );
  else {
    if (github.missing.length)
      add(
        "GitHub App",
        github.missing,
        "missing",
        `Set ${github.missing.join(", ")} (docs/github-setup.md).`,
        true,
      );
    for (const i of github.invalid)
      add("GitHub App", [i.variable], "invalid", `${i.variable} ${i.problem}.`, true);
  }

  if (!present(raw.GITHUB_WEBHOOK_SECRET)) {
    add(
      "GitHub webhooks",
      ["GITHUB_WEBHOOK_SECRET"],
      "warning",
      "Not set: the webhook endpoint answers 503, so pull request status refreshes only when a page loads or on manual sync.",
    );
  } else if (!webhookSecret(env)) {
    add(
      "GitHub webhooks",
      ["GITHUB_WEBHOOK_SECRET"],
      "invalid",
      "GITHUB_WEBHOOK_SECRET is shorter than 20 characters, so it is ignored and every webhook is refused (503). Generate one with openssl rand -hex 32.",
      true,
    );
  } else {
    add(
      "GitHub webhooks",
      ["GITHUB_WEBHOOK_SECRET"],
      "ok",
      "Webhook signatures will be verified (HMAC SHA-256).",
    );
  }

  if (!env.APP_URL)
    add(
      "App URL",
      ["APP_URL"],
      "warning",
      "Not set: pull request descriptions omit links back to findings and scan reports.",
    );
  else add("App URL", ["APP_URL"], "ok", "Pull request descriptions link back to the app.");

  // ---- File storage: optional (the app runs on the Firebase Spark plan without Cloud Storage) ----
  add(
    "File storage",
    ["REPORT_STORAGE"],
    "info",
    env.REPORT_STORAGE === "firebase"
      ? "REPORT_STORAGE=firebase: generated CSV reports are also cached in the Cloud Storage bucket, which must exist (Blaze plan for new default buckets)."
      : "Not used: usage logs are processed in memory, cleanup changes are rebuilt from the analysed commit, and CSV reports are generated on download. No Cloud Storage bucket is needed (Firebase Spark plan).",
  );

  // ---- AI provider (OpenAI-compatible Chat Completions: OpenAI, Google Gemini, …) ----
  const aiBase = resolveAiBaseUrl(env);
  const aiFamily = providerFamily(aiBase);
  if (!env.AI_PROVIDER_API_KEY) {
    add(
      "AI provider",
      [AI_ENV.apiKey],
      "missing",
      `${AI_ENV.apiKey} is not set: scans report AI_UNAVAILABLE (or AI_DISABLED when the organization setting is off) and keep deterministic findings. The app reads only ${AI_ENV.apiKey}, not OPENAI_API_KEY or GEMINI_API_KEY.`,
    );
  } else {
    const mismatch = keyEndpointMismatch(aiBase, env.AI_PROVIDER_API_KEY);
    if (mismatch) add("AI provider", [AI_ENV.apiKey, AI_ENV.baseUrl], "invalid", mismatch.replace("; the key was not sent.", ". Requests are refused before the key is sent."));
    else add("AI provider", [AI_ENV.apiKey], "ok", `${AI_ENV.apiKey} is set.`);
  }
  add(
    "AI provider",
    [AI_ENV.model],
    "info",
    env.AI_PROVIDER_MODEL
      ? `${AI_ENV.model} is set.`
      : `${AI_ENV.model} not set: the default ${defaultModelFor(aiBase)} is used.`,
  );
  const pathProblem = baseUrlProblem(aiBase);
  if (pathProblem) add("AI provider", [AI_ENV.baseUrl], "warning", pathProblem);
  else if (env.AI_PROVIDER_BASE_URL) add("AI provider", [AI_ENV.baseUrl], "ok", `${AI_ENV.baseUrl} is set (${PROVIDER_LABELS[aiFamily]}); requests go to {base}/chat/completions.`);
  else add("AI provider", [AI_ENV.baseUrl], "info", `${AI_ENV.baseUrl} not set: ${aiBase} (${PROVIDER_LABELS[aiFamily]}) is used${aiFamily === "gemini" ? `, because ${AI_ENV.apiKey} is a Google API key` : ""}.`);
  if (env.AI_PROVIDER_REASONING_EFFORT) {
    add("AI provider", ["AI_PROVIDER_REASONING_EFFORT"], "info", `reasoning_effort "${env.AI_PROVIDER_REASONING_EFFORT}" is sent with every request.`);
  } else if (aiFamily === "gemini") {
    add(
      "AI provider",
      ["AI_PROVIDER_REASONING_EFFORT"],
      "warning",
      "Not set: Gemini 2.5 models think by default, and thinking counts toward each reply's output budget, so replies can be cut off (token_limit). Set AI_PROVIDER_REASONING_EFFORT=none for gemini-2.5-flash.",
    );
  }
  add(
    "AI provider",
    [],
    "info",
    'AI explanations also need the organization setting: Settings → AI explanations → "Explain findings with AI" (stored in Firestore, not in the environment).',
  );

  // ---- Scan queue ----
  if (env.SCAN_QUEUE_DRIVER === "cloud-tasks") {
    const needed = [
      "CLOUD_TASKS_LOCATION",
      "CLOUD_TASKS_QUEUE",
      "SCAN_WORKER_URL",
      "SCAN_WORKER_SECRET",
    ] as const;
    const missing = needed.filter((k) => !env[k]);
    if (missing.length)
      add(
        "Scan queue",
        missing,
        "missing",
        `SCAN_QUEUE_DRIVER=cloud-tasks needs ${missing.join(", ")}.`,
        true,
      );
    else add("Scan queue", [...needed], "ok", "Cloud Tasks queue is configured.");
  } else {
    add(
      "Scan queue",
      ["SCAN_QUEUE_DRIVER"],
      "info",
      "Inline queue: scan steps run in the web server process (local and self-hosted).",
    );
  }

  // ---- App Check ----
  if (env.APP_CHECK_ENFORCE && !present(raw.NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY)) {
    add(
      "App Check",
      ["APP_CHECK_ENFORCE", "NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY"],
      "invalid",
      "APP_CHECK_ENFORCE=true without NEXT_PUBLIC_RECAPTCHA_ENTERPRISE_SITE_KEY rejects every sign-in.",
      true,
    );
  }

  const ready = !checks.some(
    (c) => c.required && (c.status === "missing" || c.status === "invalid"),
  );
  return { mode, checks, ready };
}

const SYMBOL: Record<CheckStatus, string> = {
  ok: "✔",
  missing: "✖",
  invalid: "✖",
  warning: "!",
  info: "·",
};

export function formatReport(report: ReadinessReport): string {
  const lines = [
    `Mode: ${report.mode === "emulators" ? "Firebase emulators" : "real Firebase project"}`,
    "",
  ];
  let area = "";
  for (const c of report.checks) {
    if (c.area !== area) {
      area = c.area;
      lines.push(area);
    }
    lines.push(`  ${SYMBOL[c.status]} ${c.status.toUpperCase().padEnd(7)} ${c.message}`);
  }
  lines.push(
    "",
    report.ready
      ? "Ready: every required setting is present."
      : "Not ready: fix the ✖ items marked above (required).",
  );
  return lines.join("\n");
}

/**
 * Opt-in live check of the AI key and model: GET {base}/models/{model}. It sends
 * the key only to the configured provider, and reports the HTTP outcome only.
 */
export async function probeAiProvider(
  env: ServerEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<ReadinessCheck> {
  const check = (status: CheckStatus, message: string): ReadinessCheck => ({
    area: "AI provider (live probe)",
    variables: [AI_ENV.apiKey, AI_ENV.model, AI_ENV.baseUrl],
    status,
    message,
    required: false,
  });
  if (!env.AI_PROVIDER_API_KEY)
    return check("missing", `${AI_ENV.apiKey} is not set; nothing to probe.`);
  const base = resolveAiBaseUrl(env).replace(/\/+$/, "");
  // Never send one provider's key to another, not even to probe.
  const mismatch = keyEndpointMismatch(base, env.AI_PROVIDER_API_KEY);
  if (mismatch) return check("invalid", mismatch);
  const model = env.AI_PROVIDER_MODEL ?? defaultModelFor(base);
  let response: Response;
  try {
    response = await fetchImpl(`${base}/models/${encodeURIComponent(model)}`, {
      headers: { Authorization: `Bearer ${env.AI_PROVIDER_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    return check(
      "invalid",
      `The AI provider could not be reached (${error instanceof Error ? error.name : "network error"}). Check ${AI_ENV.baseUrl}.`,
    );
  }
  if (response.ok) return check("ok", "The provider accepted the key and the model is available. (This doesn't prove the account has quota: a completion can still fail with HTTP 429.)");
  if (response.status === 401 || response.status === 403)
    return check("invalid", `The provider rejected ${AI_ENV.apiKey} (HTTP ${response.status}).`);
  // Google answers an invalid key with HTTP 400 (API_KEY_INVALID).
  if (response.status === 400 && providerFamily(base) === "gemini")
    return check("invalid", `The provider rejected the request (HTTP 400); for Gemini this usually means ${AI_ENV.apiKey} isn't a valid Gemini API key.`);
  if (response.status === 404)
    return check(
      "invalid",
      `Model not found, or ${AI_ENV.baseUrl} is wrong (HTTP 404). Check ${AI_ENV.model} and ${AI_ENV.baseUrl}.`,
    );
  return check(
    "warning",
    `The provider answered HTTP ${response.status}; some OpenAI-compatible providers don't implement GET /models/{model}.`,
  );
}
