import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AiScanSummaryCard } from "@/components/scans/ai-scan-summary";
import type { ScanAiSummaryView } from "@/lib/scans/view";

const base: ScanAiSummaryView = {
  status: "succeeded",
  reason: null,
  overview: "Two unused helpers were found.",
  keyPoints: [
    { text: "legacyFormat has strong evidence.", refs: [{ kind: "code_finding", id: "code-abc", label: "Unused function or constant legacyFormat in src/money.ts:6" }] },
    { text: "The checkout flag is abandoned.", refs: [{ kind: "flag", id: "old-checkout-1a2b", label: "Flag old.checkout" }] },
  ],
  riskSummary: "Callers outside the repository can't be seen.",
  cleanupSummary: "One finding may be proposed for deletion after approval.",
  uncertainty: "No usage data was imported.",
  nextSteps: ["Review legacyFormat first."],
  basis: { codeFindings: 50, flagFindings: 1, sentCodeFindings: 40, sentFlagFindings: 1 },
  droppedReferences: 1,
  provider: "openai-compatible",
  model: "gpt-4o-mini",
  promptVersion: "scan-summary-v1",
  inputTokens: 1000,
  outputTokens: 200,
  generatedAt: "2026-10-26T12:00:00.000Z",
};

describe("AI summary card", () => {
  it("shows the advisory summary with links to the cited findings and what it was based on", () => {
    render(<AiScanSummaryCard summary={base} />);
    expect(screen.getByText("Advisory")).toBeInTheDocument();
    expect(screen.getByText("Two unused helpers were found.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /legacyFormat in src\/money\.ts:6/ })).toHaveAttribute("href", "/cleanup/code-abc");
    expect(screen.getByRole("link", { name: "Flag old.checkout" })).toHaveAttribute("href", "/flags/old-checkout-1a2b");
    expect(screen.getByText("No usage data was imported.")).toBeInTheDocument();
    expect(screen.getByText(/Based on 40 of 50 unused-code finding\(s\).*left out to stay within the request size limit/)).toBeInTheDocument();
    expect(screen.getByText(/1 citation\(s\) to findings that don't exist were removed/)).toBeInTheDocument();
  });

  it("says exactly why there is no summary, and that findings are unaffected", () => {
    const { rerender } = render(<AiScanSummaryCard summary={{ ...base, status: "failed", reason: "AI summary unavailable: The AI provider did not respond in time.", overview: null, keyPoints: [] }} />);
    expect(screen.getByText("AI summary unavailable: the request failed")).toBeInTheDocument();
    expect(screen.getByText(/did not respond in time/)).toBeInTheDocument();
    expect(screen.getByText(/Findings, evidence and the CSV report are unaffected/)).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();

    rerender(<AiScanSummaryCard summary={{ ...base, status: "unavailable", reason: "Set AI_PROVIDER_API_KEY.", overview: null, keyPoints: [] }} />);
    expect(screen.getByText("AI summary unavailable: no AI provider is configured")).toBeInTheDocument();

    rerender(<AiScanSummaryCard summary={null} />);
    expect(screen.getByText("No AI summary was recorded for this scan")).toBeInTheDocument();
  });
});
