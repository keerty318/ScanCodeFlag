import "server-only";
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "@/domain/security/redact";
import { createAppJwt } from "@/lib/integrations/github/app-auth";
import type { GitHubAppConfig } from "@/lib/integrations/github/config";
import { InstallationsLookupError, listAppInstallations } from "@/lib/integrations/github/installations";

/**
 * Read-only check that GitHub accepts this server's App credentials (opt-in:
 * `npm run check:env -- --probe-github`). It signs an App JWT with
 * GITHUB_APP_PRIVATE_KEY, asks `GET /app`, compares the App's id, slug and
 * client id with the configuration, and lists the installations. It never
 * creates, changes or deletes anything, and never prints the key or the JWT.
 */

export interface AppProbeResult {
  status: "ok" | "invalid" | "warning";
  message: string;
  installations?: { id: string; account: string | null; suspended: boolean }[];
}

const appSchema = z.object({ id: z.number(), slug: z.string(), client_id: z.string().optional() });

/** GitHub's clock minus ours, in seconds (from the Date header), or null when GitHub sent none. */
function clockSkewSeconds(response: Response, now: Date): number | null {
  const date = Date.parse(response.headers.get("date") ?? "");
  return Number.isNaN(date) ? null : Math.round((date - now.getTime()) / 1000);
}

/**
 * The key's public fingerprint in the form GitHub lists under the App's
 * "Private keys" (SHA256:<base64>), so it can be matched there. Public
 * information only: derived from the public half, never the key itself.
 */
export function publicKeyFingerprint(privateKey: KeyObject | string): string | null {
  try {
    const der = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    return `SHA256:${createHash("sha256").update(der).digest("base64")}`;
  } catch {
    return null;
  }
}

async function gitHubMessage(response: Response): Promise<string | null> {
  const message = (await response.json().catch(() => ({}))) as { message?: unknown };
  return typeof message.message === "string" ? redactSecrets(message.message).slice(0, 200) : null;
}

export async function probeGitHubApp(config: Pick<GitHubAppConfig, "appId" | "privateKey" | "apiUrl" | "slug" | "clientId">, fetchImpl: typeof fetch = fetch, now: Date = new Date()): Promise<AppProbeResult> {
  const jwt = createAppJwt(config.appId, config.privateKey, now);
  let response: Response;
  try {
    response = await fetchImpl(`${config.apiUrl}/app`, { headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    return { status: "invalid", message: `GitHub couldn't be reached (${error instanceof Error ? error.name : "network error"}). Check the network and GITHUB_API_URL.` };
  }
  if (response.status === 401) {
    const message = await gitHubMessage(response);
    const skew = clockSkewSeconds(response, now);
    const clock = skew === null ? "" : Math.abs(skew) > 60 ? ` This machine's clock is ${Math.abs(skew)} s ${skew > 0 ? "behind" : "ahead of"} GitHub's: fix the system time (the App JWT is only valid for a few minutes).` : ` The system clock is in sync with GitHub (${skew >= 0 ? "+" : ""}${skew} s), so time isn't the cause.`;
    // GitHub accepts the App ID or the client ID as the JWT issuer: trying the same key with the client ID
    // tells a wrong GITHUB_APP_ID apart from a key GitHub doesn't accept for this App. Read-only.
    const viaClientId = await fetchImpl(`${config.apiUrl}/app`, { headers: { authorization: `Bearer ${createAppJwt(config.clientId, config.privateKey, now)}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (viaClientId?.ok) {
      const app = appSchema.safeParse(await viaClientId.json().catch(() => null));
      return {
        status: "invalid",
        message: `GitHub rejected the JWT with GITHUB_APP_ID as its issuer (HTTP 401${message ? `: ${message}` : ""}) but accepted the same private key with GITHUB_APP_CLIENT_ID: GITHUB_APP_ID is wrong.${app.success ? ` This App's id is ${app.data.id} (slug "${app.data.slug}"): set GITHUB_APP_ID=${app.data.id} and restart the server.` : ""}`,
      };
    }
    const fingerprint = publicKeyFingerprint(config.privateKey);
    return {
      status: "invalid",
      message: `GitHub rejected the App's credentials (HTTP 401${message ? `: ${message}` : ""}), with GITHUB_APP_ID and with GITHUB_APP_CLIENT_ID as issuer, so GitHub can't verify the JWT's signature with any key registered for this App: the private key in GITHUB_APP_PRIVATE_KEY was deleted or rotated on GitHub, or belongs to another App.${clock}${fingerprint ? ` The configured key's fingerprint is ${fingerprint}; compare it with the App's "Private keys" list on GitHub.` : ""} Generate a private key in the App's settings (Private keys → Generate a private key), put it in GITHUB_APP_PRIVATE_KEY, restart the server, and run this check again.`,
    };
  }
  if (response.status === 404) return { status: "invalid", message: "GitHub doesn't know this App (HTTP 404): check GITHUB_APP_ID." };
  if (!response.ok) return { status: "warning", message: `GitHub answered HTTP ${response.status} for GET /app; try again later.` };

  const app = appSchema.safeParse(await response.json().catch(() => null));
  if (!app.success) return { status: "warning", message: "GitHub's GET /app response had an unexpected shape." };
  const problems: string[] = [];
  if (String(app.data.id) !== config.appId) problems.push(`the key signs for App id ${app.data.id}, not GITHUB_APP_ID`);
  if (app.data.slug !== config.slug) problems.push(`the App's slug is "${app.data.slug}", but GITHUB_APP_SLUG is "${config.slug}" (the install link would 404)`);
  if (app.data.client_id && app.data.client_id !== config.clientId) problems.push("GITHUB_APP_CLIENT_ID isn't this App's client id (the sign-in step would fail)");
  if (problems.length) return { status: "invalid", message: `GitHub accepted the key, but ${problems.join("; ")}.` };

  try {
    const installations = await listAppInstallations({ apiUrl: config.apiUrl, appJwt: jwt, fetchImpl });
    const summary = installations.map((i) => ({ id: i.id, account: i.accountLogin, suspended: i.suspended }));
    const active = summary.filter((i) => !i.suspended);
    return {
      status: active.length ? "ok" : "warning",
      message: active.length
        ? `GitHub accepts the App credentials for "${app.data.slug}"; ${active.length} active installation(s): ${active.map((i) => `${i.account ?? "?"} (${i.id})`).join(", ")}${summary.length > active.length ? `; ${summary.length - active.length} suspended` : ""}.`
        : `GitHub accepts the App credentials for "${app.data.slug}", but the App has no active installation. Install it from the Repositories page (Connect GitHub).`,
      installations: summary,
    };
  } catch (error) {
    return { status: "warning", message: `GitHub accepts the App credentials, but listing installations failed: ${error instanceof InstallationsLookupError ? error.message : "unknown error"}.` };
  }
}
