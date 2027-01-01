import type { AIProvider, AiCompletionRequest, AiCompletionResult } from "@/domain/ai/types";

export type ScriptStep = string | Error | "hang" | ((request: AiCompletionRequest) => string);

/**
 * Scripted AIProvider for tests. Each call consumes the next step (the last
 * step repeats): a string is returned as the reply text, an Error is thrown,
 * "hang" never resolves (until aborted).
 */
export class FakeAiProvider implements AIProvider {
  readonly id = "fake";
  readonly model = "fake-model-1";
  readonly requests: AiCompletionRequest[] = [];
  private calls = 0;

  constructor(
    private readonly script: ScriptStep[],
    private readonly configured = true,
  ) {}

  isConfigured(): boolean {
    return this.configured;
  }

  get callCount(): number {
    return this.calls;
  }

  async complete(request: AiCompletionRequest, signal: AbortSignal): Promise<AiCompletionResult> {
    this.requests.push(request);
    const step = this.script[Math.min(this.calls, this.script.length - 1)]!;
    this.calls++;
    if (step === "hang") {
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
    }
    if (step instanceof Error) throw step;
    const text = typeof step === "function" ? step(request) : step;
    return { text, model: this.model, inputTokens: 120, outputTokens: 60 };
  }
}

export const validReply = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    classification: "abandoned",
    confidence: 0.92,
    riskLevel: "medium",
    reasoning: "No production evaluations in the configured period and all references are in inactive code paths.",
    recommendedAction: "remove_flag",
    requiresManualReview: false,
    potentialRisks: ["The flag may still be used by an untracked client."],
    ...overrides,
  });
