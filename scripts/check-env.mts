#!/usr/bin/env node
/**
 * Environment readiness check. Reports which variables are present, missing
 * or malformed, by NAME only: no value is ever printed.
 *
 *   npm run check:env                 # what `next dev` would see (.env, .env.local, .env.development…)
 *   npm run check:env -- --production # what `next start` / a build would see
 *   npm run check:env -- --json       # machine-readable
 *   npm run check:env -- --probe-ai   # opt-in: ask the AI provider whether the key and model work
 *   npm run check:env -- --probe-github # opt-in, read-only: ask GitHub whether it accepts the App's ID, key, slug and client id
 *
 * Exit code 1 when a required setting is missing or invalid.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import nextEnv from "@next/env";
import { assessEnvironment, formatReport, probeAiProvider } from "@/lib/env/readiness";
import { parseServerEnv } from "@/lib/env/server";
import { probeGitHubApp } from "@/lib/integrations/github/app-probe";
import { resolveGitHubConfig } from "@/lib/integrations/github/config";

const args = new Set(process.argv.slice(2));
const dev = !args.has("--production");
// Same loader and precedence as Next.js itself; it logs only file names.
nextEnv.loadEnvConfig(process.cwd(), dev, {
  info: () => undefined,
  error: (...m: unknown[]) => console.error(...m),
});

function adcAvailable(): boolean {
  const explicit = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (explicit) return existsSync(explicit);
  const gcloud =
    process.platform === "win32"
      ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "gcloud")
      : join(homedir(), ".config", "gcloud");
  return existsSync(join(gcloud, "application_default_credentials.json"));
}

const report = assessEnvironment(process.env, { adcAvailable: adcAvailable() });
if (args.has("--probe-ai")) {
  try {
    report.checks.push(await probeAiProvider(parseServerEnv(process.env)));
  } catch {
    report.checks.push({
      area: "AI provider (live probe)",
      variables: [],
      status: "invalid",
      message: "Skipped: the server environment is invalid (see above).",
      required: false,
    });
  }
}

if (args.has("--probe-github")) {
  const variables = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID"];
  try {
    const github = resolveGitHubConfig(parseServerEnv(process.env));
    if (!github.configured) {
      report.checks.push({ area: "GitHub App (live probe)", variables, status: "invalid", message: "Skipped: the GitHub App settings are incomplete (see above).", required: false });
    } else {
      const result = await probeGitHubApp(github.config);
      report.checks.push({ area: "GitHub App (live probe)", variables, status: result.status, message: result.message, required: false });
    }
  } catch {
    report.checks.push({ area: "GitHub App (live probe)", variables: [], status: "invalid", message: "Skipped: the server environment is invalid (see above).", required: false });
  }
}

console.log(args.has("--json") ? JSON.stringify(report, null, 2) : formatReport(report));
process.exitCode = report.ready ? 0 : 1;
