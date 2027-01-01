import type { AiFlagContext } from "@/domain/ai/types";
import type { HealthSnapshot, StateReference } from "@/domain/scans/artifacts";
import { redactSecrets as redactAll } from "@/domain/security/redact";

/**
 * Builds the minimal context sent to the AI provider for one flag:
 * the flag name, a few relevant code lines (secrets redacted, or no code at
 * all when the organization enables redactCode), aggregated usage, repository
 * activity and the deterministic signals. No raw usage rows, user ids, file
 * contents, repository names or tokens are ever included.
 */

export const MAX_AI_SNIPPETS = 5;
const MAX_SNIPPET_CHARS = 300;
const DAY_MS = 24 * 3600 * 1000;

/** Applied to every snippet sent to the provider (snippets are also redacted at detection time). */
export const redactSecrets = (code: string) => redactAll(code);

export interface AiContextInput {
  result: HealthSnapshot;
  references: readonly StateReference[];
  usage: { windowDays: number; aggregates: readonly { environment: string; evaluations: number; enabledEvaluations: number; lastSeenAt: Date }[] } | null;
  repositoryArchived: boolean;
  redactCode: boolean;
  now: Date;
}

const isConditional = (r: StateReference) => r.conditionalKind !== "none" && r.conditionalKind !== "assignment";
const ratio = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);

export function buildAiContext(input: AiContextInput): AiFlagContext {
  const { result } = input;
  // Conditional references first: they show what the flag controls.
  const snippets = input.redactCode
    ? []
    : [...input.references]
        .sort((a, b) => Number(isConditional(b)) - Number(isConditional(a)) || a.sourceFile.localeCompare(b.sourceFile) || a.lineNumber - b.lineNumber)
        .slice(0, MAX_AI_SNIPPETS)
        .map((r) => ({ file: r.sourceFile.split("/").slice(-2).join("/"), line: r.lineNumber, code: redactSecrets(r.codeSnippet).slice(0, MAX_SNIPPET_CHARS) }));

  const usage =
    input.usage && input.usage.windowDays > 0
      ? (() => {
          const total = input.usage.aggregates.reduce((n, a) => n + a.evaluations, 0);
          const enabled = input.usage.aggregates.reduce((n, a) => n + a.enabledEvaluations, 0);
          return {
            windowDays: input.usage.windowDays,
            evaluationCount: total,
            enabledRatio: ratio(enabled, total),
            environments: input.usage.aggregates.slice(0, 20).map((a) => ({
              name: a.environment,
              evaluations: a.evaluations,
              enabledRatio: ratio(a.enabledEvaluations, a.evaluations),
              daysSinceLastEvaluation: Math.max(0, Math.floor((input.now.getTime() - a.lastSeenAt.getTime()) / DAY_MS)),
            })),
          };
        })()
      : null;

  const activity = result.breakdown.find((b) => b.name === "repositoryActivity");
  return {
    flagName: result.flagKey,
    codeSnippets: snippets,
    usageSummary: usage,
    repositoryActivity: {
      archived: input.repositoryArchived,
      score: activity?.available ? activity.score : null,
      detail: activity?.available ? activity.detail : null,
    },
    deterministic: {
      classification: result.classification,
      score: result.score,
      confidence: result.confidence,
      riskLevel: result.riskLevel,
      recommendedAction: result.recommendedAction,
      reasonCodes: result.reasonCodes.slice(0, 20),
      safetyBlockers: result.safetyBlockers.slice(0, 20),
      signals: result.breakdown.map((b) => ({ name: b.name, score: b.score, weight: b.weight, available: b.available, detail: b.detail.slice(0, 300) })),
    },
  };
}
