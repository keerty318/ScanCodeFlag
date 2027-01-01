// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { toCodeAiSummary } from "@/domain/ai/code-explanations";
import { baseUrlProblem, defaultBaseUrlFor, DEFAULT_GEMINI_MODEL, defaultModelFor, GEMINI_BASE_URL, keyEndpointMismatch, keyFamily, providerFamily, resolveAiBaseUrl } from "@/domain/ai/providers";
import { AiAnalysisService } from "@/domain/ai/service";
import type { AiCodeContext, AiError } from "@/domain/ai/types";
import type { CodeFinding } from "@/domain/models/code-finding";
import { createAiService } from "@/lib/ai";
import { OpenAICompatibleProvider, parseProviderError } from "@/lib/ai/openai-compatible-provider";
import { assessEnvironment, probeAiProvider } from "@/lib/env/readiness";
import { parseServerEnv } from "@/lib/env/server";

/**
 * Google Gemini through its OpenAI-compatible endpoint, with fetch mocked:
 * no request leaves the test. Fake keys only.
 */

const GEMINI_KEY = "AIzaFAKE-gemini-key-for-tests-0000000000";
const OPENAI_KEY = "sk-proj-FAKE-openai-key-for-tests-000000";
const signal = () => new AbortController().signal;
const request = { system: "sys", user: "{}", maxOutputTokens: 700 };

type FetchArgs = [url: string, init: RequestInit];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const completion = (content: string, finish = "stop") => json(200, { model: "gemini-2.5-flash", choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 40, completion_tokens: 12 } });

function gemini(fetchImpl: (...a: FetchArgs) => Promise<Response>, options: { apiKey?: string; reasoningEffort?: "none" | "low"; baseUrl?: string } = {}) {
  const spy = vi.fn(fetchImpl);
  const provider = new OpenAICompatibleProvider({
    baseUrl: options.baseUrl ?? `${GEMINI_BASE_URL}/`,
    apiKey: options.apiKey ?? GEMINI_KEY,
    model: "gemini-2.5-flash",
    reasoningEffort: options.reasoningEffort,
    fetchImpl: spy as unknown as typeof fetch,
  });
  return { provider, spy };
}
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e as AiError,
  );

describe("recognising Gemini", () => {
  it("identifies the endpoint, its default model and path mistakes", () => {
    expect(providerFamily(GEMINI_BASE_URL)).toBe("gemini");
    expect(providerFamily("https://api.openai.com/v1")).toBe("openai");
    expect(providerFamily("http://localhost:11434/v1")).toBe("other");
    expect(defaultModelFor(GEMINI_BASE_URL)).toBe(DEFAULT_GEMINI_MODEL);
    expect(defaultModelFor("https://api.openai.com/v1")).toBe("gpt-4o-mini");
    expect(baseUrlProblem(`${GEMINI_BASE_URL}/`)).toBeNull();
    expect(baseUrlProblem("https://generativelanguage.googleapis.com/v1beta")).toMatch(/OpenAI-compatible path; use https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai/);
  });

  it("flags a key that belongs to the other provider, naming variables only", () => {
    expect(keyFamily(GEMINI_KEY)).toBe("gemini");
    expect(keyFamily(OPENAI_KEY)).toBe("openai");
    const toGoogle = keyEndpointMismatch(GEMINI_BASE_URL, OPENAI_KEY)!;
    expect(toGoogle).toMatch(/looks like an OpenAI key.*Gemini API/);
    expect(keyEndpointMismatch("https://api.openai.com/v1", GEMINI_KEY)).toMatch(/looks like a Google API key/);
    expect(keyEndpointMismatch(GEMINI_BASE_URL, GEMINI_KEY)).toBeNull();
    expect(keyEndpointMismatch("http://localhost:11434/v1", OPENAI_KEY)).toBeNull(); // unknown gateways aren't second-guessed
    expect(toGoogle).not.toContain(OPENAI_KEY);
  });

  it("recognises Google's newer AQ.… key format, and defaults a Google key to Gemini when no base URL is set", async () => {
    const NEW_GOOGLE_KEY = "AQ.FAKE-google-key-in-the-newer-format-0000000000";
    expect(keyFamily(NEW_GOOGLE_KEY)).toBe("gemini");
    expect(keyEndpointMismatch("https://api.openai.com/v1", NEW_GOOGLE_KEY)).toMatch(/looks like a Google API key/);
    expect(defaultBaseUrlFor(NEW_GOOGLE_KEY)).toBe(GEMINI_BASE_URL);
    expect(defaultBaseUrlFor(GEMINI_KEY)).toBe(GEMINI_BASE_URL);
    expect(defaultBaseUrlFor(OPENAI_KEY)).toBe("https://api.openai.com/v1");
    expect(defaultBaseUrlFor("gateway-key")).toBe("https://api.openai.com/v1");
    expect(defaultBaseUrlFor(undefined)).toBe("https://api.openai.com/v1");
    // An explicit base URL wins (and a mismatch with it is still refused elsewhere).
    expect(resolveAiBaseUrl({ AI_PROVIDER_BASE_URL: "https://api.openai.com/v1", AI_PROVIDER_API_KEY: NEW_GOOGLE_KEY })).toBe("https://api.openai.com/v1");

    // Only the key set: the service talks to Gemini with Gemini's default model.
    const svc = createAiService(parseServerEnv({ AI_PROVIDER_API_KEY: NEW_GOOGLE_KEY }));
    expect(svc.provider).toMatchObject({ id: "gemini", model: DEFAULT_GEMINI_MODEL });
    const text = assessEnvironment({ AI_PROVIDER_API_KEY: NEW_GOOGLE_KEY }, { adcAvailable: false })
      .checks.filter((c) => c.area === "AI provider")
      .map((c) => `${c.status}: ${c.message}`)
      .join("\n");
    expect(text).toContain(`AI_PROVIDER_BASE_URL not set: ${GEMINI_BASE_URL} (Google Gemini) is used, because AI_PROVIDER_API_KEY is a Google API key.`);
    expect(text).not.toContain(NEW_GOOGLE_KEY);
    expect(text).not.toMatch(/invalid:/);
  });

  it("builds the service from .env-style variables with Gemini defaults", () => {
    const svc = createAiService(parseServerEnv({ AI_PROVIDER_API_KEY: GEMINI_KEY, AI_PROVIDER_BASE_URL: GEMINI_BASE_URL, AI_PROVIDER_REASONING_EFFORT: "none" }));
    expect(svc.provider).toMatchObject({ id: "gemini", model: DEFAULT_GEMINI_MODEL });
    expect(svc.setup).toEqual({ configured: true, missing: [], optional: [{ name: "AI_PROVIDER_MODEL", default: DEFAULT_GEMINI_MODEL }] });
    expect(() => parseServerEnv({ AI_PROVIDER_REASONING_EFFORT: "maximum" })).toThrow();
  });
});

describe("Gemini requests (mocked fetch)", () => {
  it("posts a JSON-mode chat completion to Google's OpenAI-compatible endpoint", async () => {
    const { provider, spy } = gemini(async () => completion('{"ok":true}'), { reasoningEffort: "none" });
    const result = await provider.complete(request, signal());
    expect(result).toEqual({ text: '{"ok":true}', model: "gemini-2.5-flash", inputTokens: 40, outputTokens: 12 });
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${GEMINI_KEY}`);
    expect(JSON.parse(init.body as string)).toMatchObject({ model: "gemini-2.5-flash", temperature: 0, max_tokens: 700, response_format: { type: "json_object" }, reasoning_effort: "none" });
  });

  it("sends reasoning_effort only when configured", async () => {
    const { provider, spy } = gemini(async () => completion("{}"));
    await provider.complete(request, signal());
    expect(JSON.parse(spy.mock.calls[0]![1].body as string)).not.toHaveProperty("reasoning_effort");
  });

  it("refuses to send an OpenAI key to Google (and a Google key to OpenAI) before any request", async () => {
    const toGoogle = gemini(async () => completion("{}"), { apiKey: OPENAI_KEY });
    const e = await failure(toGoogle.provider.complete(request, signal()));
    expect(e).toMatchObject({ kind: "provider_error", retryable: false });
    expect(e.message).toMatch(/looks like an OpenAI key.*the key was not sent/);
    expect(toGoogle.spy).not.toHaveBeenCalled();

    const toOpenAi = gemini(async () => completion("{}"), { apiKey: GEMINI_KEY, baseUrl: "https://api.openai.com/v1" });
    expect((await failure(toOpenAi.provider.complete(request, signal()))).message).toMatch(/looks like a Google API key/);
    expect(toOpenAi.spy).not.toHaveBeenCalled();

    // Through the service: one failed attempt, no retry, no network.
    const svc = new AiAnalysisService({ provider: toGoogle.provider, config: { maxAttempts: 3, baseDelayMs: 1 }, sleep: async () => undefined });
    const outcome = await svc.explainCodeFinding({ snippet: "x" } as AiCodeContext);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider_error" }, metadata: { attempts: 1, provider: "gemini" } });
    expect(toGoogle.spy).not.toHaveBeenCalled();
  });

  it("reads Google's array-wrapped errors: invalid key, unknown model, quota with RetryInfo, server errors", async () => {
    const leaky = "API key not valid. Please pass a valid API key. key=AIzaFAKE-gemini-key-for-tests-0000000000";
    const badKey = [{ error: { code: 400, message: leaky, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] } }];
    const e400 = await failure(gemini(async () => json(400, badKey)).provider.complete(request, signal()));
    expect(e400).toMatchObject({ kind: "provider_error", retryable: false, status: 400, message: "The AI provider rejected the API key (check AI_PROVIDER_API_KEY)." });
    expect(e400.message).not.toContain("AIza");

    const e404 = await failure(gemini(async () => json(404, [{ error: { code: 404, message: "models/gemini-9 is not found", status: "NOT_FOUND" } }])).provider.complete(request, signal()));
    expect(e404).toMatchObject({ kind: "provider_error", retryable: false });
    expect(e404.message).toMatch(/HTTP 404, NOT_FOUND: check AI_PROVIDER_MODEL and AI_PROVIDER_BASE_URL.*\/v1beta\/openai/);
    expect(e404.message).not.toContain("gemini-9");

    const quota = [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } }];
    expect(await failure(gemini(async () => json(429, quota)).provider.complete(request, signal()))).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 7000 });

    expect(await failure(gemini(async () => json(503, [{ error: { code: 503, status: "UNAVAILABLE" } }])).provider.complete(request, signal()))).toMatchObject({ retryable: true, status: 503 });
    expect(parseProviderError({ error: { code: "insufficient_quota", type: "insufficient_quota" } }).code).toBe("insufficient_quota");
  });

  it("honours Gemini's retry delay between bounded attempts, then keeps the deterministic result", async () => {
    const quota = [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "4.5s" }] } }];
    const { provider, spy } = gemini(async () => json(429, quota));
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    const outcome = await new AiAnalysisService({ provider, config: { maxAttempts: 3 }, sleep }).explainCodeFinding({ snippet: "x" } as AiCodeContext);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rate_limited" }, metadata: { attempts: 3 } });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([4500, 4500]);
  });

  it("reports a reply cut off by the output budget (thinking) as token_limit", async () => {
    expect(await failure(gemini(async () => completion('{"summary": "cut', "length")).provider.complete(request, signal()))).toMatchObject({ kind: "token_limit" });
  });

  it("never lets a Gemini reply authorise a deletion the analysis doesn't allow", async () => {
    const reply = JSON.stringify({ summary: "Unused.", whatItDoes: "w", whySuspected: "y", checked: [], risks: [], additionalChecks: [], recommendation: "propose_deletion" });
    const { provider } = gemini(async () => completion(reply));
    const outcome = await new AiAnalysisService({ provider, sleep: async () => undefined }).explainCodeFinding({ snippet: "x", reviewOnly: true } as AiCodeContext);
    expect(outcome.status).toBe("succeeded");
    const reviewOnly = { actionable: false } as Pick<CodeFinding, "actionable">;
    expect(toCodeAiSummary(outcome, reviewOnly, new Date(0))).toMatchObject({ status: "succeeded", provider: "gemini", recommendation: "investigate" });
  });
});

describe("check:env with Gemini", () => {
  const AI_GEMINI = { AI_PROVIDER_BASE_URL: GEMINI_BASE_URL };
  const aiChecks = (raw: Record<string, string>) => assessEnvironment(raw, { adcAvailable: false }).checks.filter((c) => c.area === "AI provider");

  it("names the provider and default model, and warns about thinking without reasoning_effort", () => {
    const text = aiChecks({ ...AI_GEMINI, AI_PROVIDER_API_KEY: GEMINI_KEY }).map((c) => `${c.status}: ${c.message}`).join("\n");
    expect(text).toContain("ok: AI_PROVIDER_API_KEY is set.");
    expect(text).toContain(`the default ${DEFAULT_GEMINI_MODEL} is used`);
    expect(text).toContain("ok: AI_PROVIDER_BASE_URL is set (Google Gemini)");
    expect(text).toMatch(/warning: Not set: Gemini 2\.5 models think by default.*AI_PROVIDER_REASONING_EFFORT=none/);
    expect(aiChecks({ ...AI_GEMINI, AI_PROVIDER_API_KEY: GEMINI_KEY, AI_PROVIDER_REASONING_EFFORT: "none" }).some((c) => c.status === "warning")).toBe(false);
  });

  it("reports an OpenAI key with Gemini's URL as invalid, without the key", () => {
    const checks = aiChecks({ ...AI_GEMINI, AI_PROVIDER_API_KEY: OPENAI_KEY });
    expect(checks[0]).toMatchObject({ status: "invalid", message: expect.stringMatching(/looks like an OpenAI key.*refused before the key is sent/) });
    expect(JSON.stringify(checks)).not.toContain(OPENAI_KEY);
  });

  it("probes Gemini's model endpoint, and never probes with a mismatched key", async () => {
    const fetchImpl = vi.fn<(...args: FetchArgs) => Promise<Response>>(async () => json(200, { id: "gemini-2.5-flash" }));
    const ok = await probeAiProvider(parseServerEnv({ ...AI_GEMINI, AI_PROVIDER_API_KEY: GEMINI_KEY }), fetchImpl as unknown as typeof fetch);
    expect(ok.status).toBe("ok");
    expect(ok.message).toContain("doesn't prove the account has quota");
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/models/gemini-2.5-flash");

    const badKey = await probeAiProvider(parseServerEnv({ ...AI_GEMINI, AI_PROVIDER_API_KEY: GEMINI_KEY }), (async () => json(400, [{ error: { code: 400 } }])) as unknown as typeof fetch);
    expect(badKey).toMatchObject({ status: "invalid", message: expect.stringContaining("isn't a valid Gemini API key") });

    const never = vi.fn(async () => json(200, {}));
    const mismatch = await probeAiProvider(parseServerEnv({ ...AI_GEMINI, AI_PROVIDER_API_KEY: OPENAI_KEY }), never as unknown as typeof fetch);
    expect(mismatch.status).toBe("invalid");
    expect(never).not.toHaveBeenCalled();
  });
});
