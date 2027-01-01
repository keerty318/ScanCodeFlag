import { describe, expect, it } from "vitest";
import { uncertaintyFor } from "@/lib/findings/uncertainty";

describe("uncertaintyFor", () => {
  it("explains missing telemetry, dynamic keys and unavailable score components", () => {
    const u = uncertaintyFor({
      confidence: 0.364,
      reasonCodes: [
        "NO_USAGE_DATA",
        "DYNAMIC_REFERENCES_PRESENT",
        "CODE_REFERENCES",
        "NO_USAGE_DATA",
      ],
      scoreBreakdown: [
        { name: "age", available: true },
        { name: "inactivity", available: false },
        { name: "repositoryActivity", available: false },
      ],
    });
    expect(u.confidencePercent).toBe(36);
    expect(u.notes).toEqual([
      "No usage data was imported, so it's unknown whether the flag is still evaluated.",
      "Some code reads flags by computed keys; this flag might be among them.",
      "Not available for scoring: last evaluation, repository activity. Their weight was redistributed, not guessed.",
    ]);
  });

  it("has nothing to report when every signal was available", () => {
    expect(
      uncertaintyFor({
        confidence: 1,
        reasonCodes: ["CODE_REFERENCES"],
        scoreBreakdown: [{ name: "age", available: true }],
      }).notes,
    ).toEqual([]);
  });
});
