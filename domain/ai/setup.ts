/**
 * Why AI explanations are or aren't running, without exposing any secret:
 * only setting and environment variable NAMES are reported.
 */

/** Server environment variables for the OpenAI-compatible provider (see lib/ai, .env.example). */
export const AI_ENV = {
  apiKey: "AI_PROVIDER_API_KEY",
  baseUrl: "AI_PROVIDER_BASE_URL",
  model: "AI_PROVIDER_MODEL",
} as const;

export interface AiProviderSetup {
  configured: boolean;
  /** Required variables that are empty or absent (names only). */
  missing: string[];
  /** Optional variables and the default used when they are empty. */
  optional: { name: string; default: string }[];
}

export interface AiDiagnosis {
  /** The organization turned AI explanations on (Settings → AI explanations). */
  orgEnabled: boolean;
  provider: AiProviderSetup;
}

export function aiStatusFrom(d: AiDiagnosis): "enabled" | "disabled" | "unavailable" {
  if (!d.orgEnabled) return "disabled";
  return d.provider.configured ? "enabled" : "unavailable";
}

/** Exact setup steps for the server environment (names only, never values). */
export function providerSetupText(p: AiProviderSetup): string {
  if (p.configured) return "An AI provider is configured on the server.";
  const optional = p.optional.map((o) => `${o.name} (default ${o.default})`).join(", ");
  return `The server has no AI provider configured: set ${p.missing.join(", ")} in the server environment (.env.local for local development, the hosting secrets in production) and restart the server${optional ? `; optionally ${optional}` : ""}.`;
}

/** The scan warning for a run without AI, with the next step. */
export function aiWarningFor(d: AiDiagnosis): { code: "AI_DISABLED" | "AI_UNAVAILABLE"; message: string } | null {
  const status = aiStatusFrom(d);
  if (status === "enabled") return null;
  if (status === "disabled") {
    return {
      code: "AI_DISABLED",
      message: `AI explanations are off for this organization. To enable: (1) go to Settings → AI explanations and turn on "Explain findings with AI"; (2) ${providerSetupText(d.provider)} Deterministic findings were kept.`,
    };
  }
  return { code: "AI_UNAVAILABLE", message: `AI explanations are turned on, but they can't run. ${providerSetupText(d.provider)} Deterministic findings were kept.` };
}
