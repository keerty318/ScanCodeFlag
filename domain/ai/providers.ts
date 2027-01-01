import { AI_ENV } from "@/domain/ai/setup";

/**
 * Known OpenAI-compatible endpoints. One client serves them all
 * (lib/ai/openai-compatible-provider.ts); this module only recognises which
 * one is configured, so defaults, setup checks and error messages fit, and so
 * a key is never sent to a provider it obviously doesn't belong to.
 * Messages name variables only, never values.
 */

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
/** Google's OpenAI-compatible Gemini endpoint (Chat Completions at {base}/chat/completions). */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

export type ProviderFamily = "openai" | "gemini" | "other";

/** Thinking control sent as `reasoning_effort` (Gemini maps it to a thinking budget; "none" turns thinking off where the model allows). */
export const REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function providerFamily(baseUrl: string): ProviderFamily {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.openai.com") return "openai";
    if (host === "generativelanguage.googleapis.com") return "gemini";
  } catch {
    // An invalid URL is rejected by the environment schema; treat it as unknown here.
  }
  return "other";
}

export const PROVIDER_LABELS: Record<ProviderFamily, string> = { openai: "OpenAI", gemini: "Google Gemini", other: "OpenAI-compatible provider" };

export function defaultModelFor(baseUrl: string): string {
  return providerFamily(baseUrl) === "gemini" ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENAI_MODEL;
}

/**
 * What the key's well-known prefix says about its issuer: sk-… OpenAI;
 * AIza… (classic) or AQ.… (Google's newer API key format) Google.
 */
export function keyFamily(apiKey: string): "openai" | "gemini" | "unknown" {
  const key = apiKey.trim();
  if (/^sk-/.test(key)) return "openai";
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(key) || /^AQ\.[0-9A-Za-z._-]{20,}$/.test(key)) return "gemini";
  return "unknown";
}

/**
 * The endpoint used when AI_PROVIDER_BASE_URL isn't set: Gemini for a Google
 * key (sending it to OpenAI could only fail), otherwise OpenAI. An explicit
 * base URL always wins, and a mismatch with it is still refused.
 */
export function defaultBaseUrlFor(apiKey: string | undefined): string {
  return apiKey && keyFamily(apiKey) === "gemini" ? GEMINI_BASE_URL : OPENAI_BASE_URL;
}

export function resolveAiBaseUrl(env: { AI_PROVIDER_BASE_URL?: string; AI_PROVIDER_API_KEY?: string }): string {
  return env.AI_PROVIDER_BASE_URL ?? defaultBaseUrlFor(env.AI_PROVIDER_API_KEY);
}

/**
 * A key that clearly belongs to another provider than the endpoint: sending it
 * would hand one company's secret to another. Returns why (names only), or null.
 */
export function keyEndpointMismatch(baseUrl: string, apiKey: string): string | null {
  const endpoint = providerFamily(baseUrl);
  const key = keyFamily(apiKey);
  if (endpoint === "gemini" && key === "openai") {
    return `${AI_ENV.apiKey} looks like an OpenAI key (sk-…), but ${AI_ENV.baseUrl} points at Google's Gemini API. Put a Gemini API key from Google AI Studio in ${AI_ENV.apiKey}; the key was not sent.`;
  }
  if (endpoint === "openai" && key === "gemini") {
    return `${AI_ENV.apiKey} looks like a Google API key (AIza… or AQ.…), but ${AI_ENV.baseUrl} points at OpenAI. Set ${AI_ENV.baseUrl}=${GEMINI_BASE_URL} to use Gemini; the key was not sent.`;
  }
  return null;
}

/** A base URL that would make every request 404 (wrong path for a known provider), or null. */
export function baseUrlProblem(baseUrl: string): string | null {
  const family = providerFamily(baseUrl);
  const path = (() => {
    try {
      return new URL(baseUrl).pathname.replace(/\/+$/, "");
    } catch {
      return "";
    }
  })();
  if (family === "openai" && path !== "/v1") {
    return `${AI_ENV.baseUrl} points at api.openai.com without the /v1 path; requests go to {base}/chat/completions and would return 404.`;
  }
  if (family === "gemini" && path !== "/v1beta/openai") {
    return `${AI_ENV.baseUrl} points at generativelanguage.googleapis.com but not at its OpenAI-compatible path; use ${GEMINI_BASE_URL} (requests go to {base}/chat/completions).`;
  }
  return null;
}
