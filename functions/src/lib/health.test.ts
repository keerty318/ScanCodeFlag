import { describe, expect, it } from "vitest";
import { buildHealthReport } from "./health.js";

describe("buildHealthReport", () => {
  it("returns an ok status with the given version and ISO timestamp", () => {
    const report = buildHealthReport("1.2.3", new Date("2026-01-01T00:00:00Z"));
    expect(report).toEqual({
      status: "ok",
      service: "feature-flag-manager-functions",
      version: "1.2.3",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  });
});
