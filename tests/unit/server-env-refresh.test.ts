// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * `next dev` reloads an edited .env.local into process.env without restarting
 * the process. The parsed environment, the GitHub App configuration and the
 * provider (with its App-auth token cache) must follow, or the server keeps
 * signing App JWTs with the previous (rejected) key while a fresh
 * `check:env -- --probe-github` process uses the new one.
 */

const pem = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const GITHUB = {
  GITHUB_APP_ID: "1234",
  GITHUB_APP_SLUG: "scancodeflag",
  GITHUB_APP_CLIENT_ID: "Iv23liexample",
  GITHUB_APP_CLIENT_SECRET: "x".repeat(40),
  GITHUB_STATE_SECRET: "s".repeat(40),
};
const saved = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("server environment refresh", () => {
  it("re-reads the GitHub App key after process.env changes, and keeps the cache while it doesn't", async () => {
    const { getServerEnv } = await import("@/lib/env/server");
    const { getGitHubConfig } = await import("@/lib/integrations/github/config");
    const { getRepositoryProvider } = await import("@/lib/integrations/registry");

    Object.assign(process.env, GITHUB, { GITHUB_APP_PRIVATE_KEY: pem() });
    const env1 = getServerEnv();
    const config1 = getGitHubConfig();
    const provider1 = getRepositoryProvider("github");
    expect(config1.configured).toBe(true);
    // Unchanged environment: same parsed objects, same provider (and token cache).
    expect(getServerEnv()).toBe(env1);
    expect(getGitHubConfig()).toBe(config1);
    expect(getRepositoryProvider("github")).toBe(provider1);

    // A rotated key in .env.local: everything downstream is rebuilt.
    process.env.GITHUB_APP_PRIVATE_KEY = pem();
    expect(getServerEnv()).not.toBe(env1);
    const config2 = getGitHubConfig();
    expect(config2).not.toBe(config1);
    expect(config2.configured && config1.configured && config2.config.privateKey.equals(config1.config.privateKey)).toBe(false);
    expect(getRepositoryProvider("github")).not.toBe(provider1);
  });

  it("tells an unset variable from an empty one", async () => {
    const { getServerEnv } = await import("@/lib/env/server");
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const unset = getServerEnv();
    process.env.GITHUB_WEBHOOK_SECRET = "";
    expect(getServerEnv()).not.toBe(unset);
  });
});
