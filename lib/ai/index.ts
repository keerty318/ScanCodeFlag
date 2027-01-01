import "server-only";
import { AiAnalysisService } from "@/domain/ai/service";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { OpenAICompatibleProvider } from "@/lib/ai/openai-compatible-provider";
import { getServerEnv, type ServerEnv } from "@/lib/env/server";
import { AI_ENV } from "@/domain/ai/setup";
import { defaultModelFor, DEFAULT_OPENAI_MODEL, OPENAI_BASE_URL, resolveAiBaseUrl } from "@/domain/ai/providers";

/** Default for an OpenAI or unrecognised key; a Google key defaults to GEMINI_BASE_URL (resolveAiBaseUrl). */
export const DEFAULT_AI_BASE_URL = OPENAI_BASE_URL;
/** Default for OpenAI; with Gemini's base URL the default is DEFAULT_GEMINI_MODEL (defaultModelFor). */
export const DEFAULT_AI_MODEL = DEFAULT_OPENAI_MODEL;

/**
 * Server-side AI service from environment configuration. Returns a service
 * even without an API key: its provider reports "not configured", which the
 * scan pipeline turns into a deterministic-only fallback.
 */
export function createAiService(env: ServerEnv = getServerEnv()): AiAnalysisService {
  const baseUrl = resolveAiBaseUrl(env);
  const defaultModel = defaultModelFor(baseUrl);
  const provider = new OpenAICompatibleProvider({
    baseUrl,
    apiKey: env.AI_PROVIDER_API_KEY,
    model: env.AI_PROVIDER_MODEL ?? defaultModel,
    reasoningEffort: env.AI_PROVIDER_REASONING_EFFORT,
  });
  const configured = provider.isConfigured();
  return new AiAnalysisService({
    provider,
    config: {
      timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      maxAttempts: env.AI_MAX_ATTEMPTS,
      maxInputTokens: env.AI_MAX_INPUT_TOKENS,
      maxTokensPerScan: env.AI_MAX_TOKENS_PER_SCAN,
    },
    logger: jsonConsoleLogger,
    // Names only: which variables are missing, never their values.
    setup: {
      configured,
      missing: env.AI_PROVIDER_API_KEY ? [] : [AI_ENV.apiKey],
      optional: [
        ...(env.AI_PROVIDER_BASE_URL ? [] : [{ name: AI_ENV.baseUrl, default: baseUrl }]),
        ...(env.AI_PROVIDER_MODEL ? [] : [{ name: AI_ENV.model, default: defaultModel }]),
      ],
    },
  });
}
