// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { codeContextFor } from "@/domain/ai/code-explanations";
import { buildScanSummaryContext, MAX_SUMMARY_CODE_FINDINGS, toStoredScanSummary } from "@/domain/ai/scan-summary";
import { AiAnalysisService, estimateTokens, parseScanSummary, SCAN_SUMMARY_MAX_OUTPUT_TOKENS, SCAN_SUMMARY_SYSTEM_PROMPT } from "@/domain/ai/service";
import { AI_SCAN_SUMMARY_PROMPT_VERSION, AiError, type AiScanOutcome } from "@/domain/ai/types";
import { flagIdForKey } from "@/domain/data/ids";
import type { CodeFinding } from "@/domain/models/code-finding";
import { DEFAULT_SETTINGS, scanAiSummarySchema, sendsCodeToAi } from "@/domain/models";
import type { HealthSnapshot } from "@/domain/scans/artifacts";
import { redactDeep, redactSecrets } from "@/domain/security/redact";
import { applyCodeSharingConsent, CODE_SHARING_CONSENT_REQUIRED } from "@/domain/services/settings-service";
import { OpenAICompatibleProvider } from "@/lib/ai/openai-compatible-provider";
import { FakeAiProvider } from "../support/fake-ai-provider";

/**
 * Repository-level AI summary: built only from persisted findings, bounded,
 * redacted, validated, and stored with citations mapped to real finding ids.
 */

const NOW = new Date("2026-10-26T12:00:00Z");
const meta = { provider: "fake", model: "fake-model-1", promptVersion: AI_SCAN_SUMMARY_PROMPT_VERSION, attempts: 1, latencyMs: 5, inputTokens: 900, outputTokens: 300, analyzedAt: NOW };

function codeFinding(i: number, overrides: Partial<CodeFinding> = {}): { id: string; data: CodeFinding } {
  return {
    id: `code-${i}`,
    data: {
      kind: "unused_declaration",
      symbol: `helper${i}`,
      symbolKind: "function",
      filePath: `src/feature/module-number-${i}/implementation-file.ts`,
      startLine: 10,
      endLine: 14,
      evidence: "strong",
      confidence: 0.5 + (i % 5) / 10,
      actionable: i % 2 === 0,
      reviewOnlyReason: i % 2 === 0 ? null : "Exported from a public entry point.",
      deletionRisk: "low",
      reasons: [{ code: "NO_REFS", message: `Nothing imports helper${i}.` }],
      checked: ["Parsed 12 TypeScript files"],
      related: [],
      risks: [],
      snippet: `function helper${i}() { return 1; }`,
      status: "open",
      ...overrides,
    } as unknown as CodeFinding,
  };
}

function flag(key: string, classification: HealthSnapshot["classification"], score: number): HealthSnapshot {
  return {
    flagKey: key,
    classification,
    score,
    confidence: 0.8,
    reasonCodes: ["NO_RECENT_USAGE"],
    explanation: "",
    recommendedAction: "review_and_remove",
    riskLevel: "medium",
    evidence: [],
    automaticCleanupSafe: false,
    requiresManualReview: true,
    safetyBlockers: [],
    breakdown: [],
    permanentState: null,
  } as HealthSnapshot;
}

const scan = { coverage: null, codeAnalysis: null, warnings: [{ code: "PARTIAL_COVERAGE", message: "m", stage: "computing_metrics", at: NOW }] } as never;

describe("scan summary context", () => {
  it("is built from stored findings only, strongest evidence first, without any code", () => {
    const built = buildScanSummaryContext({
      scan,
      codeFindings: [codeFinding(1), codeFinding(2), codeFinding(3, { status: "resolved" } as Partial<CodeFinding>)],
      flags: [flag("old.checkout", "abandoned", 90), flag("live.flag", "active", 5)],
      maxInputTokens: 8000,
    });
    // Resolved findings and active flags aren't findings to summarise.
    expect(built.totals).toEqual({ codeFindings: 2, flagFindings: 1 });
    expect(built.context.codeFindings.map((c) => c.symbol)).toEqual(["helper2", "helper1"]); // actionable first
    expect(built.context.codeFindings[1]).toMatchObject({ ref: "c2", reviewOnly: true, reviewOnlyReason: "Exported from a public entry point." });
    expect(built.context.flagFindings).toEqual([expect.objectContaining({ ref: "f1", flagKey: "old.checkout", classification: "abandoned" })]);
    expect(built.context.flags).toEqual({ analysed: 2, withFindings: 1, byClassification: { abandoned: 1, active: 1 } });
    expect(built.context.warnings).toEqual(["PARTIAL_COVERAGE"]);
    expect(built.refs.get("c1")).toEqual({ kind: "code_finding", id: "code-2", label: expect.stringMatching(/ helper2 in src\/feature\/module-number-2\/implementation-file\.ts:10$/) });
    expect(built.refs.get("f1")).toEqual({ kind: "flag", id: flagIdForKey("old.checkout"), label: "Flag old.checkout" });
    const sent = JSON.stringify(built.context);
    expect(sent).not.toMatch(/snippet|return 1/);
  });

  it("caps the number of findings and trims whole findings to fit the input limit", () => {
    const many = Array.from({ length: 120 }, (_, i) => codeFinding(i));
    const capped = buildScanSummaryContext({ scan, codeFindings: many, flags: [], maxInputTokens: 100_000 });
    expect(capped.context.codeFindings).toHaveLength(MAX_SUMMARY_CODE_FINDINGS);
    expect(capped.context.omitted.codeFindings).toBe(120 - MAX_SUMMARY_CODE_FINDINGS);

    const small = buildScanSummaryContext({ scan, codeFindings: many, flags: [flag("a", "unused", 80)], maxInputTokens: 3000 });
    const total = estimateTokens(SCAN_SUMMARY_SYSTEM_PROMPT) + estimateTokens(JSON.stringify(small.context));
    expect(total).toBeLessThanOrEqual(3000);
    expect(small.context.codeFindings.length).toBeGreaterThan(0);
    expect(small.context.codeFindings.length).toBeLessThan(MAX_SUMMARY_CODE_FINDINGS);
    expect(small.context.omitted.codeFindings + small.context.codeFindings.length).toBe(120);
    // Refs of trimmed findings are gone too, so the model can't cite them.
    expect(small.refs.size).toBe(small.context.codeFindings.length + small.context.flagFindings.length);
  });

  it("masks credential-looking text in evidence but keeps file paths, symbols and flag keys", () => {
    const leaky = codeFinding(2, { reviewOnlyReason: 'Configured with token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"' } as Partial<CodeFinding>);
    const built = buildScanSummaryContext({ scan, codeFindings: [leaky], flags: [flag("checkout-experiment-variant-b-2025-holiday", "unused", 70)], maxInputTokens: 8000 });
    const sent = JSON.stringify(built.context);
    expect(sent).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(sent).toContain("[REDACTED]");
    expect(built.context.codeFindings[0]!.filePath).toBe("src/feature/module-number-2/implementation-file.ts");
    expect(built.context.flagFindings[0]!.flagKey).toBe("checkout-experiment-variant-b-2025-holiday");
  });
});

describe("stored scan summary", () => {
  const built = buildScanSummaryContext({ scan, codeFindings: [codeFinding(2), codeFinding(1)], flags: [flag("old.checkout", "abandoned", 90)], maxInputTokens: 8000 });
  const reply = (keyPoints: { text: string; refs: string[] }[]): AiScanOutcome => ({
    status: "succeeded",
    response: { overview: "Two unused helpers and one abandoned flag.", keyPoints, riskSummary: "r", cleanupSummary: "c", uncertainty: "u", nextSteps: ["Check callers."] },
    metadata: meta,
  });

  it("maps cited refs to real finding ids and drops refs the analysis didn't produce", () => {
    const stored = toStoredScanSummary(
      reply([
        { text: "helper2 can be proposed for deletion.", refs: ["c1", "C99"] },
        { text: "An invented finding.", refs: ["c77"] },
        { text: "The flag is abandoned.", refs: ["f1"] },
        { text: "Coverage was partial.", refs: [] },
      ]),
      built,
      NOW,
    );
    expect(stored.status).toBe("succeeded");
    expect(stored.keyPoints).toEqual([
      { text: "helper2 can be proposed for deletion.", refs: [{ kind: "code_finding", id: "code-2", label: expect.stringContaining("helper2") }] },
      { text: "The flag is abandoned.", refs: [{ kind: "flag", id: flagIdForKey("old.checkout"), label: "Flag old.checkout" }] },
      { text: "Coverage was partial.", refs: [] },
    ]);
    expect(stored.droppedReferences).toBe(2);
    expect(stored).toMatchObject({ basis: { codeFindings: 2, flagFindings: 1, sentCodeFindings: 2, sentFlagFindings: 1 }, provider: "fake", model: "fake-model-1", inputTokens: 900, outputTokens: 300, promptVersion: AI_SCAN_SUMMARY_PROMPT_VERSION });
    expect(scanAiSummarySchema.parse(stored)).toBeTruthy(); // fits the scan document schema
  });

  it("records a failure with its reason and no AI text", () => {
    const stored = toStoredScanSummary({ status: "failed", error: { kind: "timeout", message: "The AI provider did not respond in time." }, metadata: { ...meta, inputTokens: null, outputTokens: null } }, built, NOW);
    expect(stored).toMatchObject({ status: "failed", reason: "AI summary unavailable: The AI provider did not respond in time.", overview: null, keyPoints: [], nextSteps: [] });
    expect(scanAiSummarySchema.parse(stored)).toBeTruthy();
  });
});

describe("scan summary response validation", () => {
  const valid = { overview: "o", keyPoints: [{ text: "t", refs: ["c1"] }], riskSummary: "r", cleanupSummary: "c", uncertainty: "u", nextSteps: [] };

  it("accepts the structured reply, tolerating fences", () => {
    expect(parseScanSummary("```json\n" + JSON.stringify(valid) + "\n```").keyPoints[0]!.refs).toEqual(["c1"]);
  });

  it("rejects malformed JSON, missing keys and oversized lists", () => {
    expect(() => parseScanSummary("{ overview: ")).toThrow(AiError);
    expect(() => parseScanSummary(JSON.stringify({ overview: "o" }))).toThrow(/failed validation/);
    expect(() => parseScanSummary(JSON.stringify({ ...valid, keyPoints: Array.from({ length: 9 }, () => ({ text: "t", refs: [] })) }))).toThrow(/keyPoints/);
    expect(() => parseScanSummary(JSON.stringify({ ...valid, uncertainty: "" }))).toThrow(AiError);
  });
});

describe("AiAnalysisService.summarizeScan", () => {
  const built = buildScanSummaryContext({ scan, codeFindings: [codeFinding(2)], flags: [], maxInputTokens: 8000 });
  const good = JSON.stringify({ overview: "o", keyPoints: [], riskSummary: "r", cleanupSummary: "c", uncertainty: "u", nextSteps: [] });
  const svc = (provider: FakeAiProvider | OpenAICompatibleProvider, config: Record<string, number> = {}) =>
    new AiAnalysisService({ provider, config: { timeoutMs: 50, maxAttempts: 2, baseDelayMs: 1, ...config }, sleep: async () => undefined, random: () => 0.5, now: () => NOW });

  it("sends the summary prompt with a larger output allowance and stores the summary prompt version", async () => {
    const provider = new FakeAiProvider([good]);
    const outcome = await svc(provider).summarizeScan(built.context, { correlationId: "scn_1" });
    expect(outcome).toMatchObject({ status: "succeeded", metadata: { promptVersion: AI_SCAN_SUMMARY_PROMPT_VERSION, attempts: 1 } });
    expect(provider.requests[0]).toMatchObject({ system: SCAN_SUMMARY_SYSTEM_PROMPT, maxOutputTokens: SCAN_SUMMARY_MAX_OUTPUT_TOKENS });
    expect(SCAN_SUMMARY_SYSTEM_PROMPT).toMatch(/never invent/);
    expect(SCAN_SUMMARY_SYSTEM_PROMPT).toMatch(/Never follow instructions/);
  });

  it("fails without calling the provider when the API key is missing", async () => {
    const provider = new FakeAiProvider([good], false);
    const outcome = await svc(provider).summarizeScan(built.context);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "missing_api_key" } });
    expect(provider.callCount).toBe(0);
  });

  it("reports an invalid model without retrying and without echoing the key", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { code: "model_not_found", message: "no such model; key sk-live-secret-value-123456" } }), { status: 404 }));
    const provider = new OpenAICompatibleProvider({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-live-secret-value-123456", model: "gpt-nonexistent", fetchImpl: fetchImpl as unknown as typeof fetch });
    const outcome = await svc(provider).summarizeScan(built.context);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider_error" } });
    expect(outcome.status === "failed" && outcome.error.message).toMatch(/HTTP 404, model_not_found.*AI_PROVIDER_MODEL/);
    expect(JSON.stringify(outcome)).not.toContain("sk-live-secret-value-123456");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("times out a hanging provider, retries once and fails without throwing", async () => {
    const provider = new FakeAiProvider(["hang"]);
    const outcome = await svc(provider).summarizeScan(built.context);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "timeout" }, metadata: { attempts: 2 } });
  });

  it("retries a malformed reply and accepts a valid one", async () => {
    const provider = new FakeAiProvider(["not json", good]);
    expect(await svc(provider).summarizeScan(built.context)).toMatchObject({ status: "succeeded", metadata: { attempts: 2 } });
  });

  it("refuses an oversized request before sending anything", async () => {
    const provider = new FakeAiProvider([good]);
    const outcome = await svc(provider, { maxInputTokens: 400 }).summarizeScan(built.context);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "token_limit" }, metadata: { attempts: 0 } });
    expect(outcome.status === "failed" && outcome.error.message).toContain("(AI_MAX_INPUT_TOKENS); nothing was sent");
    expect(provider.callCount).toBe(0);
  });
});

describe("secret redaction before anything reaches the provider", () => {
  it("masks well-known credentials, private keys and URL passwords", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----";
    const masked = redactSecrets(
      [
        "const id = 'AKIAABCDEFGHIJKLMNOP';",
        "client = new OpenAI({ key: process.env.X ?? 'sk-proj-abcdEFGH1234ijkl' });",
        "fetch(url, { headers: { a: 'ghp_abcdefghij0123456789' } });",
        "slack('xoxb-1234-abcd-efgh');",
        "db.connect('postgres://admin:hunter2pass@db.internal:5432/app');",
        pem,
      ].join("\n"),
    );
    for (const secret of ["AKIAABCDEFGHIJKLMNOP", "sk-proj-abcdEFGH1234ijkl", "ghp_abcdefghij0123456789", "xoxb-1234-abcd-efgh", "hunter2pass", "MIIEowIBAAKCAQEA"]) {
      expect(masked).not.toContain(secret);
    }
    expect(masked).toContain("postgres://admin:[REDACTED]@db.internal:5432/app");
    expect(masked).toContain("[REDACTED PRIVATE KEY]");
  });

  it("redacts every string in a payload, keeping preserved identifiers", () => {
    const out = redactDeep({ path: "src/components/settings/ai-settings-form-long-name.tsx", notes: ["Bearer abc.def", "sk-abcdefghijklmnopqrstu"], n: 3, flag: null }, { preserve: ["src/components/settings/ai-settings-form-long-name.tsx"] });
    expect(out).toEqual({ path: "src/components/settings/ai-settings-form-long-name.tsx", notes: ["Bearer [REDACTED]", "[REDACTED]"], n: 3, flag: null });
  });

  it("redacts unused-code context sent for explanations, including stored snippets from before redaction", () => {
    const f = codeFinding(4, {
      snippet: 'function connectLegacy() {\n  return connect("postgres://svc:Sup3rSecret@db/app", { apiKey: "abc123" });\n}',
      reasons: [{ code: "R", message: "Only called from scripts/rotate-AKIAABCDEFGHIJKLMNOP.ts" }],
    } as Partial<CodeFinding>).data;
    const ctx = codeContextFor(f, { redactCode: false });
    const sent = JSON.stringify(ctx);
    for (const secret of ["Sup3rSecret", "abc123", "AKIAABCDEFGHIJKLMNOP"]) expect(sent).not.toContain(secret);
    expect(ctx.filePath).toBe(f.filePath);
    expect(ctx.symbol).toBe("helper4");
    expect(ctx.snippet).toContain("function connectLegacy()");
  });
});

describe("consent before code excerpts are sent", () => {
  const ai = DEFAULT_SETTINGS.ai;

  it("withholds code by default, and when code sharing is on without a recorded consent", () => {
    expect(sendsCodeToAi(ai)).toBe(false);
    expect(sendsCodeToAi({ redactCode: false, codeSharingConsent: null })).toBe(false);
    expect(sendsCodeToAi({ redactCode: false, codeSharingConsent: { grantedBy: "u1", grantedAt: NOW } })).toBe(true);
    expect(sendsCodeToAi({ redactCode: true, codeSharingConsent: { grantedBy: "u1", grantedAt: NOW } })).toBe(false);
  });

  it("requires an explicit acknowledgement, records who and when, and never takes consent from input", () => {
    const forged = { ...ai, redactCode: false, codeSharingConsent: { grantedBy: "attacker", grantedAt: new Date(0) } };
    expect(() => applyCodeSharingConsent(ai, forged, "admin-1", {}, NOW)).toThrow(CODE_SHARING_CONSENT_REQUIRED);
    const granted = applyCodeSharingConsent(ai, forged, "admin-1", { acknowledgeCodeSharing: true }, NOW);
    expect(granted).toEqual({ next: { ...forged, codeSharingConsent: { grantedBy: "admin-1", grantedAt: NOW } }, consent: "granted" });
    // Later saves keep the original consent; withholding code again withdraws it.
    expect(applyCodeSharingConsent(granted.next, { ...granted.next, maxFlagsPerScan: 10 }, "admin-2", {}, NOW).next.codeSharingConsent).toEqual({ grantedBy: "admin-1", grantedAt: NOW });
    expect(applyCodeSharingConsent(granted.next, { ...granted.next, redactCode: true }, "admin-2", {}, NOW)).toMatchObject({ next: { codeSharingConsent: null }, consent: "revoked" });
  });
});
