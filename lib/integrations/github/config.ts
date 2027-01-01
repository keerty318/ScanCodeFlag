import "server-only";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { getServerEnv, type ServerEnv } from "@/lib/env/server";

export interface GitHubAppConfig {
  appId: string;
  privateKey: KeyObject;
  slug: string;
  clientId: string;
  clientSecret: string;
  stateSecret: string;
  apiUrl: string;
  webUrl: string;
}

/** A variable that is set but unusable, and why (never includes the value). */
export interface InvalidVariable {
  variable: string;
  problem: string;
}

export type GitHubConfigStatus =
  | { configured: true; config: GitHubAppConfig }
  | { configured: false; missing: string[]; invalid: InvalidVariable[] };

/** Accepts a PEM (optionally with literal "\n") or a base64-encoded PEM. */
export function parsePrivateKey(value: string): KeyObject {
  const pem = value.includes("-----BEGIN")
    ? value.replace(/\\n/g, "\n")
    : Buffer.from(value, "base64").toString("utf8");
  try {
    return createPrivateKey(pem);
  } catch {
    throw new Error("GITHUB_APP_PRIVATE_KEY is not a valid PEM private key");
  }
}

const isUrl = (v: string) => {
  try {
    return ["https:", "http:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};

/**
 * Reads the GitHub App settings. Never throws: missing and malformed values
 * are reported by name (values are never echoed), so the UI can say exactly
 * what to fix while the rest of the application keeps working.
 */
export function resolveGitHubConfig(env: ServerEnv): GitHubConfigStatus {
  const required = {
    GITHUB_APP_ID: env.GITHUB_APP_ID,
    GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY,
    GITHUB_APP_SLUG: env.GITHUB_APP_SLUG,
    GITHUB_APP_CLIENT_ID: env.GITHUB_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: env.GITHUB_APP_CLIENT_SECRET,
    GITHUB_STATE_SECRET: env.GITHUB_STATE_SECRET,
  };
  const missing = Object.entries(required)
    .filter(([, v]) => !v)
    .map(([k]) => k);

  const invalid: InvalidVariable[] = [];
  if (env.GITHUB_APP_ID && !/^\d+$/.test(env.GITHUB_APP_ID)) {
    invalid.push({ variable: "GITHUB_APP_ID", problem: "must be the numeric App ID (App settings → General → App ID)" });
  }
  if (env.GITHUB_APP_SLUG && !/^[a-z0-9-]+$/.test(env.GITHUB_APP_SLUG)) {
    invalid.push({ variable: "GITHUB_APP_SLUG", problem: "must be the lowercase slug from https://github.com/apps/<slug>" });
  }
  if (env.GITHUB_STATE_SECRET && env.GITHUB_STATE_SECRET.length < 32) {
    invalid.push({ variable: "GITHUB_STATE_SECRET", problem: "must be at least 32 characters (e.g. openssl rand -base64 48)" });
  }
  for (const variable of ["GITHUB_API_URL", "GITHUB_WEB_URL"] as const) {
    if (env[variable] && !isUrl(env[variable]!)) invalid.push({ variable, problem: "must be an http(s) URL" });
  }
  let privateKey: KeyObject | null = null;
  if (env.GITHUB_APP_PRIVATE_KEY) {
    try {
      privateKey = parsePrivateKey(env.GITHUB_APP_PRIVATE_KEY);
    } catch {
      invalid.push({ variable: "GITHUB_APP_PRIVATE_KEY", problem: "isn't a valid PEM private key (paste the .pem contents, or base64 of it)" });
    }
  }

  if (missing.length || invalid.length || !privateKey) return { configured: false, missing, invalid };
  return {
    configured: true,
    config: {
      appId: env.GITHUB_APP_ID!,
      privateKey,
      slug: env.GITHUB_APP_SLUG!,
      clientId: env.GITHUB_APP_CLIENT_ID!,
      clientSecret: env.GITHUB_APP_CLIENT_SECRET!,
      stateSecret: env.GITHUB_STATE_SECRET!,
      apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, ""),
      webUrl: (env.GITHUB_WEB_URL ?? "https://github.com").replace(/\/$/, ""),
    },
  };
}

let cached: { env: ServerEnv; status: GitHubConfigStatus } | undefined;

/** Rebuilt whenever the server environment changes (getServerEnv returns a new object then). */
export function getGitHubConfig(): GitHubConfigStatus {
  const env = getServerEnv();
  if (cached?.env !== env) cached = { env, status: resolveGitHubConfig(env) };
  return cached.status;
}

/** The webhook secret when it is usable (set and ≥20 characters), otherwise null. */
export function webhookSecret(env: ServerEnv = getServerEnv()): string | null {
  return env.GITHUB_WEBHOOK_SECRET && env.GITHUB_WEBHOOK_SECRET.length >= 20 ? env.GITHUB_WEBHOOK_SECRET : null;
}
