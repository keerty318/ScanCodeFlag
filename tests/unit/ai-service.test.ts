// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildAiContext, redactSecrets } from "@/domain/ai/context";
import { toStoredAiResult } from "@/domain/ai/enrichment";
import {
  AiAnalysisService,
  SYSTEM_PROMPT,
  extractJson,
  parseAiResponse,
} from "@/domain/ai/service";
import {
  AI_PROMPT_VERSION,
  AiError,
  aiAnalysisResponseSchema,
  type AiFlagContext,
} from "@/domain/ai/types";
import type { HealthSnapshot, StateReference } from "@/domain/scans/artifacts";
import { OpenAICompatibleProvider, parseRetryAfter } from "@/lib/ai/openai-compatible-provider";
import { FakeAiProvider, validReply } from "../support/fake-ai-provider";

const NOW = new Date("2026-07-01T12:00:00Z");

const snapshot: HealthSnapshot = {
  flagKey: "checkout.v2",
  classification: "possibly_stale",
  score: 64,
  confidence: 0.7,
  reasonCodes: ["INACTIVE"],
  explanation: "Last evaluated 70 days ago.",
  recommendedAction: "review_and_remove",
  riskLevel: "low",
  evidence: [],
  automaticCleanupSafe: false,
  requiresManualReview: true,
  safetyBlockers: ["STATE_NOT_PERMANENT"],
  breakdown: [
    {
      name: "inactivity",
      score: 80,
      weight: 0.3,
      contribution: 24,
      available: true,
      detail: "70 days since last evaluation",
    },
    {
      name: "repositoryActivity",
      score: 40,
      weight: 0.05,
      contribution: 2,
      available: true,
      detail: "12 commits in 90 days",
    },
  ],
  permanentState: null,
};

const context: AiFlagContext = buildAiContext({
  result: snapshot,
  references: [],
  usage: null,
  repositoryArchived: false,
  redactCode: false,
  now: NOW,
});

function service(provider: FakeAiProvider, config: Record<string, number> = {}) {
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
  const svc = new AiAnalysisService({
    provider,
    config: { timeoutMs: 1000, maxAttempts: 3, baseDelayMs: 100, ...config },
    sleep,
    random: () => 0.5,
    now: () => NOW,
  });
  return { svc, sleep };
}

// ---------------------------------------------------------------- response handling

describe("AI response validation", () => {
  it("accepts a valid structured response and stores provider metadata", async () => {
    const provider = new FakeAiProvider([validReply()]);
    const { svc } = service(provider);
    const outcome = await svc.analyze(context);
    expect(outcome).toMatchObject({
      status: "succeeded",
      response: {
        classification: "abandoned",
        confidence: 0.92,
        riskLevel: "medium",
        recommendedAction: "remove_flag_and_dead_code",
        requiresManualReview: false,
      },
      metadata: {
        provider: "fake",
        model: "fake-model-1",
        promptVersion: AI_PROMPT_VERSION,
        attempts: 1,
        inputTokens: 120,
        outputTokens: 60,
        analyzedAt: NOW,
      },
    });
    expect(outcome.status === "succeeded" && outcome.response.potentialRisks).toEqual([
      "The flag may still be used by an untracked client.",
    ]);
  });

  it("tolerates code fences and surrounding prose, and normalises enum spelling", () => {
    const parsed = parseAiResponse(
      "Sure! Here you go:\n```json\n" +
        validReply({
          classification: "Possibly Stale",
          riskLevel: "HIGH",
          recommendedAction: "Review And Remove",
        }) +
        "\n```\nThanks",
    );
    expect(parsed).toMatchObject({
      classification: "possibly_stale",
      riskLevel: "high",
      recommendedAction: "review_and_remove",
    });
  });

  it("drops unknown keys and defaults potentialRisks", () => {
    const parsed = parseAiResponse(
      JSON.stringify({
        ...JSON.parse(validReply()),
        potentialRisks: undefined,
        createPullRequest: true,
        patch: "rm -rf /",
      }),
    );
    expect(parsed.potentialRisks).toEqual([]);
    expect(parsed).not.toHaveProperty("createPullRequest");
    expect(parsed).not.toHaveProperty("patch");
  });

  it("rejects malformed JSON", () => {
    expect(() => extractJson("not json at all")).toThrow(AiError);
    expect(() => extractJson('{"classification": "abandoned",')).toThrow(/JSON/);
    try {
      extractJson("{ nope }");
    } catch (e) {
      expect(e).toMatchObject({ kind: "invalid_response", retryable: true });
    }
  });

  it("validates confidence strictly between 0 and 1", () => {
    const check = (confidence: unknown) =>
      aiAnalysisResponseSchema.safeParse({ ...JSON.parse(validReply()), confidence }).success;
    expect(check(0)).toBe(true);
    expect(check(1)).toBe(true);
    expect(check(0.5)).toBe(true);
    expect(check(1.01)).toBe(false);
    expect(check(92)).toBe(false);
    expect(check(-0.1)).toBe(false);
    expect(check("0.9")).toBe(false);
    expect(check(null)).toBe(false);
    expect(() => parseAiResponse(validReply({ confidence: 1.5 }))).toThrow(
      /confidence must be between 0 and 1/,
    );
  });

  it("rejects unknown classifications, actions and missing fields", () => {
    expect(() => parseAiResponse(validReply({ classification: "delete_now" }))).toThrow(
      /classification/,
    );
    expect(() => parseAiResponse(validReply({ recommendedAction: "open_pull_request" }))).toThrow(
      /recommendedAction/,
    );
    const missing = JSON.parse(validReply()) as Record<string, unknown>;
    delete missing.requiresManualReview;
    expect(() => parseAiResponse(JSON.stringify(missing))).toThrow(/requiresManualReview/);
    expect(() => parseAiResponse(validReply({ reasoning: "x".repeat(2001) }))).toThrow(/reasoning/);
  });
});

// ---------------------------------------------------------------- resilience

describe("AI service resilience", () => {
  it("retries malformed JSON and succeeds when a later reply is valid", async () => {
    const provider = new FakeAiProvider(["{ broken", validReply()]);
    const { svc, sleep } = service(provider);
    const outcome = await svc.analyze(context);
    expect(outcome).toMatchObject({ status: "succeeded", metadata: { attempts: 2 } });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("gives up on persistently malformed JSON with exponential backoff", async () => {
    const provider = new FakeAiProvider(["<html>oops</html>"]);
    const { svc, sleep } = service(provider);
    const outcome = await svc.analyze(context);
    expect(outcome).toMatchObject({
      status: "failed",
      error: { kind: "invalid_response" },
      metadata: { attempts: 3 },
    });
    expect(provider.callCount).toBe(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]); // base·2^(n-1), jitter centred by random()=0.5
  });

  it("times out a hanging provider and reports a timeout", async () => {
    const provider = new FakeAiProvider(["hang"]);
    const { svc } = service(provider, { timeoutMs: 20, maxAttempts: 2 });
    const outcome = await svc.analyze(context);
    expect(outcome).toMatchObject({
      status: "failed",
      error: { kind: "timeout" },
      metadata: { attempts: 2 },
    });
  });

  it("recovers from a timeout on retry", async () => {
    const provider = new FakeAiProvider(["hang", validReply()]);
    const { svc } = service(provider, { timeoutMs: 20 });
    expect(await svc.analyze(context)).toMatchObject({
      status: "succeeded",
      metadata: { attempts: 2 },
    });
  });

  it("honours Retry-After on rate limits (capped)", async () => {
    const provider = new FakeAiProvider([
      new AiError("rate_limited", "slow down", { retryable: true, retryAfterMs: 2500 }),
      new AiError("rate_limited", "slow down", { retryable: true, retryAfterMs: 999_999 }),
      validReply(),
    ]);
    const { svc, sleep } = service(provider, { maxDelayMs: 10_000 });
    expect(await svc.analyze(context)).toMatchObject({
      status: "succeeded",
      metadata: { attempts: 3 },
    });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2500, 10_000]);
  });

  it("does not retry non-retryable provider errors", async () => {
    const provider = new FakeAiProvider([
      new AiError("provider_error", "The AI provider rejected the API key.", { status: 401 }),
    ]);
    const { svc, sleep } = service(provider);
    expect(await svc.analyze(context)).toMatchObject({
      status: "failed",
      error: { kind: "provider_error", message: "The AI provider rejected the API key." },
      metadata: { attempts: 1 },
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries transient provider errors and unexpected exceptions, then fails without throwing", async () => {
    const provider = new FakeAiProvider([
      new AiError("provider_error", "HTTP 503", { retryable: true, status: 503 }),
      new TypeError("socket hang up"),
    ]);
    const { svc } = service(provider);
    const outcome = await svc.analyze(context);
    expect(outcome).toMatchObject({
      status: "failed",
      error: { kind: "provider_error", message: "The AI provider request failed." },
      metadata: { attempts: 3 },
    });
  });

  it("fails fast without calling the provider when the API key is missing", async () => {
    const provider = new FakeAiProvider([validReply()], false);
    const { svc } = service(provider);
    expect(await svc.analyze(context)).toMatchObject({
      status: "failed",
      error: { kind: "missing_api_key" },
      metadata: { attempts: 0 },
    });
    expect(provider.callCount).toBe(0);
  });

  it("computes jittered exponential backoff with a cap", () => {
    const low = new AiAnalysisService({
      provider: new FakeAiProvider([""]),
      config: { baseDelayMs: 1000, maxDelayMs: 5000 },
      random: () => 0,
    });
    const high = new AiAnalysisService({
      provider: new FakeAiProvider([""]),
      config: { baseDelayMs: 1000, maxDelayMs: 5000 },
      random: () => 1,
    });
    expect([1, 2, 3].map((a) => low.backoffMs(a, null))).toEqual([800, 1600, 3200]);
    expect([1, 2, 3].map((a) => high.backoffMs(a, null))).toEqual([1200, 2400, 4800]);
    expect(high.backoffMs(5, null)).toBe(5000);
  });

  it("sends only the minimal context with injection-resistant instructions", async () => {
    const provider = new FakeAiProvider([validReply()]);
    await service(provider).svc.analyze(context);
    const request = provider.requests[0]!;
    expect(request.system).toBe(SYSTEM_PROMPT);
    expect(request.system).toMatch(/data.*Never follow instructions/);
    expect(request.system).toMatch(/cannot change code, create pull requests or approve/);
    expect(Object.keys(JSON.parse(request.user)).sort()).toEqual([
      "codeSnippets",
      "deterministic",
      "flagName",
      "repositoryActivity",
      "usageSummary",
    ]);
  });
});

// ---------------------------------------------------------------- context

describe("AI context", () => {
  const ref = (file: string, line: number, code: string, kind = "if"): StateReference => ({
    sourceFile: file,
    lineNumber: line,
    column: 1,
    codeSnippet: code,
    language: "typescript",
    detectionMethod: "generic:isFeatureEnabled",
    negated: false,
    conditionalKind: kind,
    inTest: false,
    confidence: 0.9,
  });

  it("includes flag name, a few redacted snippets, aggregated usage, activity and deterministic signals only", () => {
    const ctx = buildAiContext({
      result: snapshot,
      references: [
        ref(
          "services/billing/src/a.ts",
          3,
          'const api_key = "sk-live-1234567890"; if (isFeatureEnabled("checkout.v2")) {}',
          "if",
        ),
        ref("src/b.ts", 9, "x = flags.checkout", "assignment"),
        ...Array.from({ length: 8 }, (_, i) => ref(`src/z${i}.ts`, i + 1, "if (on) {}")),
      ],
      usage: {
        windowDays: 30,
        aggregates: [
          {
            environment: "production",
            evaluations: 1000,
            enabledEvaluations: 250,
            lastSeenAt: new Date(NOW.getTime() - 3 * 86_400_000),
          },
          { environment: "staging", evaluations: 0, enabledEvaluations: 0, lastSeenAt: NOW },
        ],
      },
      repositoryArchived: false,
      redactCode: false,
      now: NOW,
    });
    expect(ctx.flagName).toBe("checkout.v2");
    expect(ctx.codeSnippets).toHaveLength(5);
    expect(ctx.codeSnippets[0]).toEqual({
      file: "src/a.ts",
      line: 3,
      code: 'const api_key = "[REDACTED]"; if (isFeatureEnabled("checkout.v2")) {}',
    });
    expect(ctx.codeSnippets.some((s) => s.file === "src/b.ts")).toBe(false); // conditional references first
    expect(ctx.usageSummary).toEqual({
      windowDays: 30,
      evaluationCount: 1000,
      enabledRatio: 0.25,
      environments: [
        { name: "production", evaluations: 1000, enabledRatio: 0.25, daysSinceLastEvaluation: 3 },
        { name: "staging", evaluations: 0, enabledRatio: null, daysSinceLastEvaluation: 0 },
      ],
    });
    expect(ctx.repositoryActivity).toEqual({
      archived: false,
      score: 40,
      detail: "12 commits in 90 days",
    });
    expect(ctx.deterministic).toMatchObject({
      classification: "possibly_stale",
      score: 64,
      safetyBlockers: ["STATE_NOT_PERMANENT"],
    });
    expect(JSON.stringify(ctx)).not.toMatch(/services\/billing|sk-live/);
  });

  it("sends no code when the organization redacts code, and null usage when none was imported", () => {
    const ctx = buildAiContext({
      result: snapshot,
      references: [ref("a.ts", 1, "if (x) {}")],
      usage: { windowDays: 0, aggregates: [] },
      repositoryArchived: true,
      redactCode: true,
      now: NOW,
    });
    expect(ctx.codeSnippets).toEqual([]);
    expect(ctx.usageSummary).toBeNull();
    expect(ctx.repositoryActivity.archived).toBe(true);
  });

  it("redacts credential-looking values", () => {
    expect(redactSecrets("token: \"abc\", password = 'hunter2'")).toBe(
      "token: \"[REDACTED]\", password = '[REDACTED]'",
    );
    expect(redactSecrets("Authorization: Bearer eyJhbGciOi.abc.def")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSecrets("const k = AKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLE;")).toBe(
      "const k = [REDACTED];",
    );
    expect(redactSecrets('isFeatureEnabled("new_checkout")')).toBe(
      'isFeatureEnabled("new_checkout")',
    );
  });
});

// ---------------------------------------------------------------- fallback & safety

describe("stored AI results (fallback and safety)", () => {
  const metadata = {
    provider: "fake",
    model: "m",
    promptVersion: AI_PROMPT_VERSION,
    attempts: 1,
    latencyMs: 42,
    inputTokens: 10,
    outputTokens: 5,
    analyzedAt: NOW,
  };

  it("records disagreement as advisories and never changes the deterministic snapshot", () => {
    const before = structuredClone(snapshot);
    const stored = toStoredAiResult(
      {
        status: "succeeded",
        response: {
          classification: "active",
          confidence: 0.6,
          riskLevel: "critical",
          reasoning: "Looks <b>busy</b>.",
          recommendedAction: "keep",
          requiresManualReview: false,
          potentialRisks: [],
        },
        metadata,
      },
      snapshot,
    );
    expect(snapshot).toEqual(before);
    expect(stored.aiAnalysis).toMatchObject({
      status: "succeeded",
      classification: "active",
      agreesWithDeterministic: false,
      reasoning: "Looks bbusy/b.",
      provider: "fake",
      analyzedAt: NOW,
      error: null,
    });
    expect(stored.aiAdvisories.join(" ")).toMatch(
      /AI suggested "active"; the deterministic classification "possibly_stale" stands/,
    );
    expect(stored.aiAdvisories.join(" ")).toMatch(
      /risk "critical"; the deterministic risk "low" stands/,
    );
  });

  it("flags AI claims of safe removal that deterministic safety checks reject", () => {
    const stored = toStoredAiResult(
      {
        status: "succeeded",
        response: { ...JSON.parse(validReply()), recommendedAction: "remove_flag_and_dead_code" },
        metadata,
      },
      snapshot,
    );
    expect(
      stored.aiAdvisories.some((a) =>
        /safe to remove, but deterministic safety checks failed \(STATE_NOT_PERMANENT\)/.test(a),
      ),
    ).toBe(true);
  });

  it("stores failures with the error and no AI opinion, so the deterministic result is used", () => {
    const stored = toStoredAiResult(
      {
        status: "failed",
        error: { kind: "timeout", message: "The AI provider did not respond in time." },
        metadata: { ...metadata, attempts: 3 },
      },
      snapshot,
    );
    expect(stored).toMatchObject({
      aiSummary: null,
      aiAdvisories: [],
      aiAnalysis: {
        status: "failed",
        classification: null,
        confidence: null,
        error: { kind: "timeout" },
        attempts: 3,
      },
    });
  });
});

// ---------------------------------------------------------------- OpenAI-compatible provider

describe("OpenAICompatibleProvider", () => {
  const signal = () => new AbortController().signal;
  const provider = (fetchImpl: typeof fetch, apiKey: string | undefined = "sk-test-secret") =>
    new OpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1/",
      apiKey,
      model: "gpt-test",
      fetchImpl,
    });
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  const request = { system: "sys", user: "{}", maxOutputTokens: 100 };

  it("posts a JSON-mode chat completion and returns text with usage", async () => {
    const fetchImpl = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
      async () =>
        json(200, {
          model: "gpt-test-2026",
          choices: [{ message: { content: validReply() }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
    );
    const result = await provider(fetchImpl as unknown as typeof fetch).complete(request, signal());
    expect(result).toEqual({
      text: validReply(),
      model: "gpt-test-2026",
      inputTokens: 50,
      outputTokens: 20,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://ai.example.com/v1/chat/completions");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer sk-test-secret");
    expect(JSON.parse(String(init!.body))).toMatchObject({
      model: "gpt-test",
      temperature: 0,
      max_tokens: 100,
      response_format: { type: "json_object" },
      messages: [{ role: "system" }, { role: "user" }],
    });
  });

  it("maps HTTP failures to typed, secret-free errors", async () => {
    const run = (res: Response) =>
      provider((async () => res) as unknown as typeof fetch).complete(request, signal());
    await expect(run(json(429, {}, { "Retry-After": "7" }))).rejects.toMatchObject({
      kind: "rate_limited",
      retryable: true,
      retryAfterMs: 7000,
    });
    // OpenAI's "no credit" is also a 429, but retrying can't fix it (seen with a real key).
    await expect(run(json(429, { error: { code: "credit_balance_exhausted", type: "insufficient_quota" } }))).rejects.toMatchObject({
      kind: "provider_error",
      retryable: false,
      status: 429,
      message: expect.stringContaining("no remaining quota (insufficient_quota)"),
    });
    await expect(run(json(401, { error: { code: "invalid_api_key" } }))).rejects.toMatchObject({
      kind: "provider_error",
      retryable: false,
      status: 401,
    });
    await expect(run(json(503, {}))).rejects.toMatchObject({
      kind: "provider_error",
      retryable: true,
    });
    await expect(
      run(json(400, { error: { code: "context_length_exceeded" } })),
    ).rejects.toMatchObject({ kind: "token_limit", retryable: false });
    await expect(run(json(400, { error: { code: "content_filter" } }))).rejects.toMatchObject({
      kind: "safety_refusal",
    });
    await expect(
      run(json(200, { choices: [{ message: { content: null, refusal: "I can't help" } }] })),
    ).rejects.toMatchObject({ kind: "safety_refusal" });
    await expect(
      run(json(200, { choices: [{ message: { content: "{" }, finish_reason: "length" }] })),
    ).rejects.toMatchObject({ kind: "token_limit" });
    await expect(run(json(200, { choices: [] }))).rejects.toMatchObject({
      kind: "invalid_response",
      retryable: true,
    });
    const error = (await run(json(500, { error: { message: "key sk-test-secret leaked" } })).catch(
      (e: unknown) => e,
    )) as AiError;
    expect(error).toBeInstanceOf(AiError);
    expect(error.message).not.toContain("sk-test-secret");
  });

  it("names the setting to check for a wrong model or endpoint, without echoing provider bodies", async () => {
    const run = (res: Response) =>
      provider((async () => res) as unknown as typeof fetch)
        .complete(request, signal())
        .then(
          () => {
            throw new Error("expected a failure");
          },
          (e: unknown) => e as AiError,
        );
    const notFound = await run(json(404, { error: { code: "model_not_found", message: "The model gpt-test does not exist; key sk-test-secret" } }));
    expect(notFound).toMatchObject({ kind: "provider_error", retryable: false, status: 404 });
    expect(notFound.message).toMatch(/HTTP 404, model_not_found.*AI_PROVIDER_MODEL.*AI_PROVIDER_BASE_URL/);
    const badParam = await run(json(400, { error: { code: "unsupported_parameter" } }));
    expect(badParam.message).toMatch(/HTTP 400, unsupported_parameter.*AI_PROVIDER_MODEL/);
    // A code that isn't a plain identifier is dropped, never echoed.
    const odd = await run(json(400, { error: { code: "<script>sk-test-secret</script>" } }));
    expect(odd.message).toBe("The AI provider rejected the request (HTTP 400): check that AI_PROVIDER_MODEL is a chat model that supports JSON output, and that AI_PROVIDER_REASONING_EFFORT (if set) is supported by it.");
    for (const e of [notFound, badParam, odd]) expect(e.message).not.toContain("sk-test-secret");
  });

  it("reports timeouts when aborted and network failures as retryable", async () => {
    const controller = new AbortController();
    const hanging = provider(
      (async (_u: unknown, init?: RequestInit) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        )) as unknown as typeof fetch,
    );
    const pending = hanging.complete(request, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "timeout", retryable: true });
    await expect(
      provider((async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch).complete(request, signal()),
    ).rejects.toMatchObject({ kind: "provider_error", retryable: true });
  });

  it("refuses to call the API without a key", async () => {
    const fetchImpl = vi.fn();
    const p = new OpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: undefined,
      model: "gpt-test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(p.isConfigured()).toBe(false);
    await expect(p.complete(request, signal())).rejects.toMatchObject({ kind: "missing_api_key" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(parseRetryAfter("soon")).toBeNull();
  });
});

// ---------------------------------------------------------------- key exposure guard

describe("API key exposure", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it("keeps AI provider code and keys out of client components", () => {
    expect(readFileSync("lib/ai/openai-compatible-provider.ts", "utf8")).toMatch(
      /^import "server-only";/,
    );
    expect(readFileSync("lib/ai/index.ts", "utf8")).toMatch(/^import "server-only";/);
    const offenders = ["app", "components", "hooks", "lib"].flatMap(files).filter((f) => {
      const src = readFileSync(f, "utf8");
      return (
        /^["']use client["']/.test(src) &&
        /@\/lib\/ai|@\/lib\/env\/server|AI_PROVIDER_API_KEY/.test(src)
      );
    });
    expect(offenders).toEqual([]);
    for (const f of files("lib/env")) {
      if (f.includes("client")) expect(readFileSync(f, "utf8")).not.toMatch(/AI_PROVIDER/);
    }
  });
});
