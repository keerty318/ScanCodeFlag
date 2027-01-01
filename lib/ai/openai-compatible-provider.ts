import "server-only";
import { keyEndpointMismatch, providerFamily, type ReasoningEffort } from "@/domain/ai/providers";
import { AiError, type AIProvider, type AiCompletionRequest, type AiCompletionResult } from "@/domain/ai/types";

/**
 * Chat Completions client for any OpenAI-compatible API (OpenAI, Google Gemini's
 * OpenAI-compatible endpoint, Azure OpenAI via a compatible gateway, vLLM,
 * Ollama, OpenRouter…). Server-only: the API key is read from server
 * environment variables and never leaves the server. Error responses are
 * mapped to AiError kinds; provider bodies are not echoed (they can contain
 * request details).
 */
export interface OpenAICompatibleConfig {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  /** Sent as `reasoning_effort` when set (e.g. "none" turns Gemini 2.5 Flash's thinking off, so it doesn't use the output budget). */
  reasoningEffort?: ReasoningEffort;
  fetchImpl?: typeof fetch;
}

interface ChatCompletionResponse {
  model?: string;
  choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * The error of a failed response. OpenAI sends `{ error: { code, type } }`;
 * Gemini's compatible endpoint may send `[{ error: { code: 400, status, message, details } }]`.
 * Only short identifiers and the retry delay are kept, never messages.
 */
export interface ProviderErrorInfo {
  /** e.g. insufficient_quota, model_not_found, RESOURCE_EXHAUSTED, INVALID_ARGUMENT */
  code: string;
  /** Machine reasons from the body (e.g. Google's API_KEY_INVALID). */
  reasons: string[];
  /** Google RetryInfo.retryDelay ("7s"), in milliseconds. */
  retryDelayMs: number | null;
}

const IDENTIFIER = /^[A-Za-z0-9_.-]{1,60}$/;

export function parseProviderError(body: unknown): ProviderErrorInfo {
  const root = (Array.isArray(body) ? body[0] : body) as { error?: Record<string, unknown> } | undefined;
  const error = root && typeof root === "object" ? root.error : undefined;
  const pick = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && IDENTIFIER.test(v)) ?? "";
  const code = error ? pick(error.code, error.type, error.status) : "";
  const reasons: string[] = [];
  let retryDelayMs: number | null = null;
  const details = Array.isArray(error?.details) ? (error.details as Record<string, unknown>[]) : [];
  for (const d of details) {
    if (typeof d?.reason === "string" && IDENTIFIER.test(d.reason)) reasons.push(d.reason);
    const delay = typeof d?.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay) : null;
    if (delay) retryDelayMs = Math.round(Number(delay[1]) * 1000);
  }
  // Google states an invalid key in the message only for some errors; recognise it without keeping the text.
  if (typeof error?.message === "string" && /API key not valid/i.test(error.message)) reasons.push("API_KEY_INVALID");
  return { code, reasons, retryDelayMs };
}

/** Retry-After as seconds or an HTTP date → milliseconds (null if absent/invalid). */
export function parseRetryAfter(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export class OpenAICompatibleProvider implements AIProvider {
  /** Stored with every analysis: "gemini" for Google's endpoint, "openai-compatible" otherwise. */
  readonly id: string;
  readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: OpenAICompatibleConfig) {
    this.id = providerFamily(config.baseUrl) === "gemini" ? "gemini" : "openai-compatible";
    this.model = config.model;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.config.apiKey && this.config.baseUrl && this.config.model);
  }

  async complete(request: AiCompletionRequest, signal: AbortSignal): Promise<AiCompletionResult> {
    if (!this.config.apiKey) throw new AiError("missing_api_key", "No AI provider API key is configured (set AI_PROVIDER_API_KEY on the server).");
    // Never send one provider's key to another (checked before any network call).
    const mismatch = keyEndpointMismatch(this.config.baseUrl, this.config.apiKey);
    if (mismatch) throw new AiError("provider_error", mismatch);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${this.config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: request.maxOutputTokens,
          response_format: { type: "json_object" },
          ...(this.config.reasoningEffort ? { reasoning_effort: this.config.reasoningEffort } : {}),
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
        }),
      });
    } catch (error) {
      if (signal.aborted) throw new AiError("timeout", "The AI provider did not respond in time.", { retryable: true });
      throw new AiError("provider_error", `The AI provider could not be reached (${error instanceof Error ? error.name : "network error"}).`, { retryable: true });
    }

    if (!response.ok) {
      const info = parseProviderError(await response.json().catch(() => ({})));
      const code = info.code;
      // OpenAI also answers 429 when the account has no credit: retrying can't help.
      if (response.status === 429 && /insufficient_quota|credit_balance|billing/i.test(code)) {
        throw new AiError("provider_error", "The AI provider account has no remaining quota (insufficient_quota): add billing credit for the key in AI_PROVIDER_API_KEY. Deterministic findings were kept.", { status: 429 });
      }
      if (response.status === 429) {
        // Gemini reports both per-minute limits and quota as RESOURCE_EXHAUSTED; its RetryInfo says when to retry.
        throw new AiError("rate_limited", "The AI provider rate limit or quota was reached.", {
          retryable: true,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")) ?? info.retryDelayMs,
          status: 429,
        });
      }
      // Google answers an invalid key with HTTP 400 (API_KEY_INVALID), not 401.
      if (response.status === 401 || response.status === 403 || info.reasons.includes("API_KEY_INVALID")) {
        throw new AiError("provider_error", "The AI provider rejected the API key (check AI_PROVIDER_API_KEY).", { status: response.status });
      }
      if (/context_length|max_tokens|too_long/i.test(code)) {
        throw new AiError("token_limit", "The request exceeded the model's token limit.", { status: response.status });
      }
      if (/content_filter|safety/i.test(code)) {
        throw new AiError("safety_refusal", "The AI provider declined the request.", { status: response.status });
      }
      // Provider error codes are short identifiers (e.g. model_not_found, NOT_FOUND); anything else is dropped.
      const safeCode = code ? `, ${code}` : "";
      if (response.status === 404) {
        throw new AiError("provider_error", `The AI provider returned HTTP 404${safeCode}: check AI_PROVIDER_MODEL and AI_PROVIDER_BASE_URL (for OpenAI it must end in /v1, for Gemini in /v1beta/openai).`, { status: 404 });
      }
      if (response.status === 400) {
        throw new AiError("provider_error", `The AI provider rejected the request (HTTP 400${safeCode}): check that AI_PROVIDER_MODEL is a chat model that supports JSON output, and that AI_PROVIDER_REASONING_EFFORT (if set) is supported by it.`, { status: 400 });
      }
      const retryable = response.status === 408 || response.status === 409 || response.status >= 500;
      throw new AiError("provider_error", `The AI provider returned HTTP ${response.status}.`, { retryable, status: response.status });
    }

    const body = (await response.json().catch(() => {
      throw new AiError("invalid_response", "The AI provider returned a non-JSON body.", { retryable: true });
    })) as ChatCompletionResponse;
    const choice = body.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason === "content_filter") {
      throw new AiError("safety_refusal", "The AI provider declined to answer.");
    }
    if (choice?.finish_reason === "length") {
      throw new AiError("token_limit", "The AI reply was cut off by the token limit.");
    }
    const text = choice?.message?.content;
    if (!text) throw new AiError("invalid_response", "The AI provider returned an empty reply.", { retryable: true });
    return {
      text,
      model: body.model ?? this.model,
      inputTokens: body.usage?.prompt_tokens ?? null,
      outputTokens: body.usage?.completion_tokens ?? null,
    };
  }
}
