/**
 * What the analysis could not establish for a finding, in plain language.
 * Built only from stored fields (confidence, reason codes, score components);
 * nothing is inferred.
 */

const COMPONENT_LABELS: Record<string, string> = {
  age: "flag age",
  inactivity: "last evaluation",
  permanentState: "production on/off state",
  lowUsage: "evaluation volume",
  codeComplexity: "code references",
  repositoryActivity: "repository activity",
};

const UNCERTAINTY_REASONS: Record<string, string> = {
  INSUFFICIENT_DATA: "There isn't enough data to classify this flag reliably.",
  NO_CODE_SCAN: "No code scan has run, so code references are unknown.",
  NO_USAGE_DATA: "No usage data was imported, so it's unknown whether the flag is still evaluated.",
  SPARSE_USAGE: "Too few evaluations were recorded to trust usage-based conclusions.",
  FALLBACK_UNKNOWN:
    "The code's fallback value couldn't be determined, so the surviving branch is uncertain.",
  DYNAMIC_REFERENCES_PRESENT:
    "Some code reads flags by computed keys; this flag might be among them.",
  ABANDONED_NEEDS_USAGE: "It looks abandoned, but inactivity can't be proven without usage data.",
};

export interface UncertaintySummary {
  confidencePercent: number;
  notes: string[];
}

export function uncertaintyFor(f: {
  confidence: number;
  reasonCodes: readonly string[];
  scoreBreakdown: readonly { name: string; available: boolean }[];
}): UncertaintySummary {
  const notes = f.reasonCodes
    .map((c) => UNCERTAINTY_REASONS[c])
    .filter((n): n is string => Boolean(n));
  const missing = f.scoreBreakdown
    .filter((c) => !c.available)
    .map((c) => COMPONENT_LABELS[c.name] ?? c.name);
  if (missing.length)
    notes.push(
      `Not available for scoring: ${missing.join(", ")}. Their weight was redistributed, not guessed.`,
    );
  return { confidencePercent: Math.round(f.confidence * 100), notes: [...new Set(notes)] };
}
