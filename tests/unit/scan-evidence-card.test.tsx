import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScanEvidenceCard } from "@/components/flags/scan-evidence-card";
import type { FlagScanEvidence } from "@/lib/flags/scan-evidence";

const base: FlagScanEvidence = {
  scanId: "scan-1",
  repositoryFullName: "ada-gh/shop",
  branch: "main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  scannedAt: new Date("2026-10-25T12:00:00Z"),
  providers: [{ id: "launchdarkly", label: "LaunchDarkly", via: "code" }],
  declarations: [],
  references: [
    {
      sourceFile: "src/search.ts",
      lineNumber: 4,
      column: 30,
      codeSnippet: 'if (ldClient.variation("beta.search", user, false)) {',
      language: "typescript",
      detectionMethod: "launchdarkly:variation",
      negated: true,
      conditionalKind: "if",
      inTest: false,
      confidence: 0.95,
    },
    {
      sourceFile: "tests/search.test.ts",
      lineNumber: 2,
      column: 9,
      codeSnippet: 'variation("beta.search")',
      language: "typescript",
      detectionMethod: "launchdarkly:variation",
      negated: false,
      conditionalKind: "argument",
      inTest: true,
      confidence: 0.8,
    },
  ],
  testReferenceCount: 1,
  related: [
    {
      relatedKey: "express_pay",
      kind: "same_condition",
      sourceFile: "src/search.ts",
      lineNumber: 4,
    },
  ],
  sdkDependencies: [
    {
      provider: "launchdarkly",
      packageName: "@launchdarkly/node-server-sdk",
      version: "^9.4.0",
      manifest: "package.json",
    },
  ],
  recommendation: "REVIEW",
};

describe("ScanEvidenceCard", () => {
  it("shows commit, provider with its evidence, references, test references and related flags", () => {
    render(<ScanEvidenceCard flagKey="beta.search" evidence={base} />);
    expect(screen.getByTitle(base.commitSha!)).toHaveTextContent("0123456");
    expect(screen.getByText("LaunchDarkly")).toBeInTheDocument();
    expect(
      screen.getByText(
        /SDK in dependencies: @launchdarkly\/node-server-sdk \^9.4.0 \(package.json\)/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("References (2, 1 in tests)")).toBeInTheDocument();
    expect(screen.getByText("src/search.ts:4")).toBeInTheDocument();
    expect(screen.getByText("if condition (negated)")).toBeInTheDocument();
    expect(screen.getByText("express_pay")).toBeInTheDocument();
    expect(screen.getByText(/None found in the repository/)).toBeInTheDocument();
  });

  it("says unknown instead of inventing a provider, commit or code reference", () => {
    render(
      <ScanEvidenceCard
        flagKey="legacy_banner"
        evidence={{
          ...base,
          commitSha: null,
          providers: [],
          references: [],
          testReferenceCount: 0,
          related: [],
          sdkDependencies: [],
          declarations: [
            {
              sourceFile: "config/flags.json",
              lineNumber: 5,
              format: "json",
              provider: "config",
              defaultValue: null,
              codeSnippet: '"legacy_banner": false',
              inTest: false,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(/at commit/)).toHaveTextContent("at commit unknown");
    expect(screen.getByText(/Unknown: only generic patterns/)).toBeInTheDocument();
    expect(screen.getByText(/configuration · default unknown/)).toBeInTheDocument();
    expect(screen.getByText(/declared in configuration only/)).toBeInTheDocument();
  });

  it("explains a flag that hasn't been scanned", () => {
    render(<ScanEvidenceCard flagKey="x" evidence={null} />);
    expect(screen.getByText(/hasn't been seen by a repository scan yet/)).toBeInTheDocument();
  });
});

describe("ScanEvidenceCard recommendation", () => {
  it("shows the latest scan's KEEP / REVIEW / CLEANUP verdict", () => {
    render(<ScanEvidenceCard flagKey="beta.search" evidence={{ ...base, recommendation: "CLEANUP" }} />);
    expect(screen.getByText("CLEANUP")).toBeInTheDocument();
  });
});
