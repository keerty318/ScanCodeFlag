// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assessEnvironment,
  formatReport,
  probeAiProvider,
  type ReadinessReport,
} from "@/lib/env/readiness";
import { parseServerEnv } from "@/lib/env/server";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const CLIENT = {
  NEXT_PUBLIC_FIREBASE_API_KEY: "AIzaPUBLIC-api-key-value",
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "proj.firebaseapp.com",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "proj",
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "proj.appspot.com",
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "1234",
  NEXT_PUBLIC_FIREBASE_APP_ID: "1:1234:web:abc",
};
const GITHUB = {
  GITHUB_APP_ID: "98765",
  GITHUB_APP_PRIVATE_KEY: Buffer.from(PEM).toString("base64"),
  GITHUB_APP_SLUG: "scancodeflag",
  GITHUB_APP_CLIENT_ID: "Iv1.CLIENTIDSECRETISH",
  GITHUB_APP_CLIENT_SECRET: "gh-client-secret-DO-NOT-PRINT-0001",
  GITHUB_STATE_SECRET: "state-secret-DO-NOT-PRINT-000000000000000",
};
const serviceAccount = (projectId = "proj") =>
  JSON.stringify({
    project_id: projectId,
    client_email: "svc@proj.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\\nSA-KEY-DO-NOT-PRINT\\n-----END PRIVATE KEY-----\\n",
  });

const noAdc = { adcAvailable: false };
const byArea = (r: ReadinessReport, area: string) => r.checks.filter((c) => c.area === area);
const statusOf = (r: ReadinessReport, area: string, variable: string) =>
  r.checks.find((c) => c.area === area && c.variables.includes(variable))?.status;

describe("assessEnvironment: missing variables", () => {
  it("reports every missing area by name on an empty environment", () => {
    const r = assessEnvironment({}, noAdc);
    expect(r.ready).toBe(false);
    expect(r.mode).toBe("real-project");
    expect(byArea(r, "Firebase client")[0]).toMatchObject({ status: "missing", required: true });
    expect(byArea(r, "Firebase client")[0]!.variables).toEqual(
      expect.arrayContaining(["NEXT_PUBLIC_FIREBASE_API_KEY", "NEXT_PUBLIC_FIREBASE_PROJECT_ID"]),
    );
    expect(byArea(r, "Firebase Admin")[0]).toMatchObject({ status: "missing", required: true });
    expect(byArea(r, "GitHub App")[0]!.variables).toEqual([
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY",
      "GITHUB_APP_SLUG",
      "GITHUB_APP_CLIENT_ID",
      "GITHUB_APP_CLIENT_SECRET",
      "GITHUB_STATE_SECRET",
    ]);
    expect(statusOf(r, "AI provider", "AI_PROVIDER_API_KEY")).toBe("missing");
    expect(statusOf(r, "GitHub webhooks", "GITHUB_WEBHOOK_SECRET")).toBe("warning");
    expect(statusOf(r, "App URL", "APP_URL")).toBe("warning");
  });

  it("is ready with Firebase, Admin credentials and GitHub; AI, webhooks and APP_URL are optional", () => {
    const r = assessEnvironment({ ...CLIENT, ...GITHUB }, { adcAvailable: true });
    expect(r.ready).toBe(true);
    expect(statusOf(r, "Firebase Admin", "GOOGLE_APPLICATION_CREDENTIALS")).toBe("ok");
    expect(statusOf(r, "AI provider", "AI_PROVIDER_API_KEY")).toBe("missing"); // reported, not blocking
  });

  it("says the app reads AI_PROVIDER_API_KEY, not OPENAI_API_KEY", () => {
    const r = assessEnvironment({ ...CLIENT, OPENAI_API_KEY: "sk-wrong-name" }, noAdc);
    expect(r.checks.find((c) => c.variables.includes("AI_PROVIDER_API_KEY"))!.message).toMatch(
      /not OPENAI_API_KEY/,
    );
  });

  it("reports the AI defaults that apply, and a base URL missing /v1", () => {
    const defaults = assessEnvironment({ AI_PROVIDER_API_KEY: "sk-x" }, noAdc);
    expect(
      byArea(defaults, "AI provider")
        .map((c) => c.message)
        .join("\n"),
    ).toMatch(/gpt-4o-mini[\s\S]*https:\/\/api\.openai\.com\/v1/);
    const noV1 = assessEnvironment(
      { AI_PROVIDER_API_KEY: "sk-x", AI_PROVIDER_BASE_URL: "https://api.openai.com" },
      noAdc,
    );
    expect(statusOf(noV1, "AI provider", "AI_PROVIDER_BASE_URL")).toBe("warning");
  });

  it("requires the Cloud Tasks settings only with the cloud-tasks driver", () => {
    const r = assessEnvironment(
      { ...CLIENT, ...GITHUB, SCAN_QUEUE_DRIVER: "cloud-tasks" },
      { adcAvailable: true },
    );
    expect(r.ready).toBe(false);
    expect(byArea(r, "Scan queue")[0]!.variables).toEqual([
      "CLOUD_TASKS_LOCATION",
      "CLOUD_TASKS_QUEUE",
      "SCAN_WORKER_URL",
      "SCAN_WORKER_SECRET",
    ]);
  });

  it("flags App Check enforcement without a site key", () => {
    const r = assessEnvironment(
      { ...CLIENT, ...GITHUB, APP_CHECK_ENFORCE: "true" },
      { adcAvailable: true },
    );
    expect(byArea(r, "App Check")[0]).toMatchObject({ status: "invalid", required: true });
  });
});

describe("assessEnvironment: Firebase Admin modes", () => {
  it("emulator mode needs no credentials, and explains how to start it", () => {
    const r = assessEnvironment(
      { ...CLIENT, ...GITHUB, NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true" },
      noAdc,
    );
    expect(r.mode).toBe("emulators");
    expect(byArea(r, "Firebase Admin")[0]).toMatchObject({ status: "info" });
    expect(byArea(r, "Firebase Admin")[0]!.message).toMatch(/npm run dev:emulators/);
    expect(r.ready).toBe(true);
  });

  it("refuses a partial emulator setup", () => {
    const r = assessEnvironment({ ...CLIENT, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }, noAdc);
    expect(byArea(r, "Firebase Admin")[0]).toMatchObject({ status: "invalid", required: true });
  });

  it("accepts a service-account key for the same project and rejects one for another project or a broken one", () => {
    expect(
      statusOf(
        assessEnvironment({ ...CLIENT, FIREBASE_SERVICE_ACCOUNT_KEY: serviceAccount() }, noAdc),
        "Firebase Admin",
        "FIREBASE_SERVICE_ACCOUNT_KEY",
      ),
    ).toBe("ok");
    expect(
      statusOf(
        assessEnvironment(
          { ...CLIENT, FIREBASE_SERVICE_ACCOUNT_KEY: serviceAccount("other") },
          noAdc,
        ),
        "Firebase Admin",
        "FIREBASE_SERVICE_ACCOUNT_KEY",
      ),
    ).toBe("invalid");
    expect(
      statusOf(
        assessEnvironment({ ...CLIENT, FIREBASE_SERVICE_ACCOUNT_KEY: "{broken" }, noAdc),
        "Firebase Admin",
        "FIREBASE_SERVICE_ACCOUNT_KEY",
      ),
    ).toBe("invalid");
  });
});

describe("assessEnvironment: webhook secret and malformed values", () => {
  it("distinguishes a missing, too-short and usable webhook secret", () => {
    expect(statusOf(assessEnvironment({}, noAdc), "GitHub webhooks", "GITHUB_WEBHOOK_SECRET")).toBe(
      "warning",
    );
    const short = assessEnvironment({ GITHUB_WEBHOOK_SECRET: "short-secret" }, noAdc);
    expect(byArea(short, "GitHub webhooks")[0]).toMatchObject({
      status: "invalid",
      required: true,
    });
    expect(
      statusOf(
        assessEnvironment({ GITHUB_WEBHOOK_SECRET: "w".repeat(32) }, noAdc),
        "GitHub webhooks",
        "GITHUB_WEBHOOK_SECRET",
      ),
    ).toBe("ok");
  });

  it("reports malformed values by name and keeps assessing the rest", () => {
    const r = assessEnvironment(
      {
        ...CLIENT,
        ...GITHUB,
        APP_URL: "not a url",
        AI_PROVIDER_BASE_URL: "also-bad",
        SCAN_QUEUE_DRIVER: "nope",
      },
      { adcAvailable: true },
    );
    const invalid = byArea(r, "Server environment").map((c) => c.variables[0]);
    expect(invalid).toEqual(
      expect.arrayContaining(["APP_URL", "AI_PROVIDER_BASE_URL", "SCAN_QUEUE_DRIVER"]),
    );
    expect(statusOf(r, "GitHub App", "GITHUB_APP_ID")).toBe("ok");
    expect(r.ready).toBe(false);
  });
});

describe("secret redaction", () => {
  const SECRETS: Record<string, string> = {
    ...GITHUB,
    GITHUB_APP_ID: "not-numeric-SECRET-A1", // invalid → reported, value never echoed
    GITHUB_WEBHOOK_SECRET: "webhook-SECRET-B2", // too short → reported
    AI_PROVIDER_API_KEY: "sk-SECRET-C3-proj-abcdef",
    AI_PROVIDER_MODEL: "model-SECRET-D4",
    AI_PROVIDER_BASE_URL: "https://user:pass-SECRET-E5@llm.example.com/v1?key=SECRET-F6",
    APP_URL: "https://SECRET-G7.example.com",
    FIREBASE_SERVICE_ACCOUNT_KEY: "SECRET-H8-not-json",
    SCAN_WORKER_SECRET: "SECRET-I9-too-short",
    NEXT_PUBLIC_FIREBASE_API_KEY: "SECRET-J10",
  };
  const leaks = (text: string) =>
    Object.values(SECRETS).filter((v) => text.includes(v) || /SECRET-[A-Z]\d+/.test(text));

  it("never prints a value in the text report or the JSON report", () => {
    const report = assessEnvironment(SECRETS, noAdc);
    expect(leaks(formatReport(report))).toEqual([]);
    expect(leaks(JSON.stringify(report))).toEqual([]);
    // …while still naming what to fix.
    expect(formatReport(report)).toMatch(/GITHUB_APP_ID/);
    expect(formatReport(report)).toMatch(/GITHUB_WEBHOOK_SECRET/);
    expect(formatReport(report)).toMatch(/FIREBASE_SERVICE_ACCOUNT_KEY/);
  });

  it("the AI probe sends the key only to the provider and reports only the outcome", async () => {
    const env = parseServerEnv({
      AI_PROVIDER_API_KEY: "sk-SECRET-K11",
      AI_PROVIDER_MODEL: "gpt-4o-mini",
    });
    const seen: { url: string; auth: string | null }[] = [];
    const fetchFor = (status: number) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ error: { message: "echo sk-SECRET-K11" } }), {
          status,
        });
      }) as typeof fetch;
    const ok = await probeAiProvider(env, fetchFor(200));
    expect(ok.status).toBe("ok");
    expect(seen[0]).toEqual({
      url: "https://api.openai.com/v1/models/gpt-4o-mini",
      auth: "Bearer sk-SECRET-K11",
    });
    for (const [status, expected] of [
      [401, "invalid"],
      [404, "invalid"],
      [500, "warning"],
    ] as const) {
      const result = await probeAiProvider(env, fetchFor(status));
      expect(result.status).toBe(expected);
      expect(JSON.stringify(result)).not.toMatch(/SECRET/);
    }
    expect((await probeAiProvider(parseServerEnv({}), fetchFor(200))).status).toBe("missing");
  });
});
