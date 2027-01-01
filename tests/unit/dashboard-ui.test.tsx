import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addFindingCommentAction,
  findingActionAction,
  overrideClassificationAction,
} from "@/app/(app)/findings/actions";
import { ClassificationDistribution, TrendChart } from "@/components/dashboard/trend-chart";
import { FilterBar } from "@/components/filters/filter-bar";
import {
  EvidenceList,
  EvidenceTimeline,
  ScoreBreakdown,
  AiExplanation,
} from "@/components/findings/evidence";
import { FindingActions, type FindingActionsProps } from "@/components/findings/finding-actions";
import { FindingComments } from "@/components/findings/finding-comments";
import { FindingsTable } from "@/components/findings/findings-table";
import { FlagsTable } from "@/components/flags/flags-table";
import { WorkspaceProvider, type WorkspaceValue } from "@/components/providers/workspace-provider";
import { Pagination } from "@/components/shared/pagination";
import type { TrendPoint } from "@/domain/dashboard/metrics";
import type { Role } from "@/domain/rbac/roles";
import type { FindingRow, FlagRow } from "@/lib/dashboard/views";

const replace = vi.fn();
let search = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/findings",
  useSearchParams: () => search,
}));
vi.mock("@/app/(app)/findings/actions", () => ({
  findingActionAction: vi.fn(),
  overrideClassificationAction: vi.fn(),
  addFindingCommentAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const workspace = (role: Role): WorkspaceValue => ({
  user: { uid: "u1", email: "u1@acme.dev", displayName: "U1", photoURL: null },
  organization: { id: "org1", name: "Acme", role },
  organizations: [{ id: "org1", name: "Acme", role }],
});
const withRole = (role: Role, ui: React.ReactNode) =>
  render(<WorkspaceProvider value={workspace(role)}>{ui}</WorkspaceProvider>);

const NOW = new Date("2026-06-30T12:00:00Z");

beforeEach(() => {
  replace.mockReset();
  search = new URLSearchParams();
  vi.mocked(findingActionAction)
    .mockReset()
    .mockResolvedValue({ ok: true, data: { status: "reviewed", changed: true } });
  vi.mocked(overrideClassificationAction).mockReset().mockResolvedValue({ ok: true, data: null });
  vi.mocked(addFindingCommentAction)
    .mockReset()
    .mockResolvedValue({ ok: true, data: { commentId: "c1" } });
});

// ---------------------------------------------------------------- actions

const actionProps: FindingActionsProps = {
  findingId: "f1",
  flagKey: "checkout.v2",
  status: "open",
  classification: "abandoned",
  deterministicClassification: "abandoned",
  overridden: false,
  impact: ["Cleanup touches 2 references in 1 file (typescript)."],
};

describe("FindingActions", () => {
  it("is read-only for viewers", () => {
    withRole("viewer", <FindingActions {...actionProps} />);
    expect(screen.getByText(/view-only access/i)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("marks a finding reviewed", async () => {
    withRole("maintainer", <FindingActions {...actionProps} />);
    await userEvent.click(screen.getByRole("button", { name: /mark reviewed/i }));
    expect(findingActionAction).toHaveBeenCalledWith({
      orgId: "org1",
      findingId: "f1",
      action: { action: "review" },
    });
  });

  it("requires a reason before ignoring", async () => {
    vi.mocked(findingActionAction).mockResolvedValue({
      ok: true,
      data: { status: "ignored", changed: true },
    });
    withRole("maintainer", <FindingActions {...actionProps} />);
    await userEvent.click(screen.getByRole("button", { name: /ignore/i }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Ignore finding" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Reason"), "Kept on purpose");
    await userEvent.click(confirm);
    expect(findingActionAction).toHaveBeenCalledWith({
      orgId: "org1",
      findingId: "f1",
      action: { action: "ignore", reason: "Kept on purpose" },
    });
  });

  it("confirms cleanup approval, explaining that no PR is created and showing the impact", async () => {
    withRole("maintainer", <FindingActions {...actionProps} />);
    await userEvent.click(screen.getByRole("button", { name: /approve cleanup/i }));
    expect(findingActionAction).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByText(/does not change any code or open a pull request/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(actionProps.impact[0]!)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve cleanup" }));
    expect(findingActionAction).toHaveBeenCalledWith({
      orgId: "org1",
      findingId: "f1",
      action: { action: "approve_cleanup" },
    });
  });

  it("disables approval for ineligible classifications and explains why", () => {
    withRole(
      "admin",
      <FindingActions
        {...actionProps}
        classification="high_risk"
        deterministicClassification="high_risk"
      />,
    );
    expect(screen.getByRole("button", { name: /approve cleanup/i })).toBeDisabled();
    expect(screen.getByText(/change the classification first/i)).toBeInTheDocument();
  });

  it("offers reject and reopen (not approve) once approved", () => {
    withRole("maintainer", <FindingActions {...actionProps} status="approved" />);
    expect(screen.queryByRole("button", { name: /approve cleanup/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reject cleanup/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reopen/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /mark reviewed/i })).not.toBeInTheDocument();
  });

  it("only allows reopening an ignored finding", () => {
    withRole("maintainer", <FindingActions {...actionProps} status="ignored" />);
    const names = screen.getAllByRole("button").map((b) => b.textContent?.trim());
    expect(names).toEqual(["Change classification…", "Reopen"]);
  });

  it("requires a reason to change the classification", async () => {
    withRole("maintainer", <FindingActions {...actionProps} classification="unused" overridden />);
    expect(screen.getByText(/changed by a person/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /change classification/i }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Save classification" })).toBeDisabled();
  });

  it("snoozes with a preset", async () => {
    vi.mocked(findingActionAction).mockResolvedValue({
      ok: true,
      data: { status: "snoozed", changed: true },
    });
    withRole("maintainer", <FindingActions {...actionProps} />);
    await userEvent.click(screen.getByRole("button", { name: /snooze/i }));
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "7 days" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Snooze" }));
    const call = vi.mocked(findingActionAction).mock.calls[0]![0];
    expect(call.action).toMatchObject({
      action: "snooze",
      until: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T23:59:59\.000Z$/),
    });
  });
});

// ---------------------------------------------------------------- comments

describe("FindingComments", () => {
  it("lists comments and posts a new one", async () => {
    withRole(
      "viewer",
      <FindingComments
        findingId="f1"
        comments={[
          {
            id: "c0",
            authorUid: "u2",
            authorName: "Ada",
            body: "Still used by iOS?",
            createdAt: NOW.toISOString(),
          },
        ]}
      />,
    );
    expect(screen.getByText("Still used by iOS?")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Comment" });
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Add a comment"), "  Checked: no  ");
    await userEvent.click(submit);
    expect(addFindingCommentAction).toHaveBeenCalledWith({
      orgId: "org1",
      findingId: "f1",
      body: "Checked: no",
    });
  });
});

// ---------------------------------------------------------------- filters

describe("FilterBar", () => {
  const facets = {
    repositories: ["r1"],
    branches: ["main"],
    environments: ["production"],
    languages: ["go"],
    methods: ["unleash:isEnabled"],
  };

  it("writes the search to the URL and resets the page", async () => {
    search = new URLSearchParams("page=3&risk=high");
    render(
      <FilterBar
        fields={["q", "sort", "risk"]}
        facets={facets}
        repositoryNames={{ r1: "acme/web" }}
      />,
    );
    await userEvent.type(screen.getByLabelText("Search flag keys"), "checkout{Enter}");
    expect(replace).toHaveBeenCalledWith("/findings?risk=high&q=checkout", { scroll: false });
  });

  it("applies a score range on blur and clears all filters but the sort", async () => {
    search = new URLSearchParams("sort=score&classification=abandoned");
    render(<FilterBar fields={["score", "classification"]} facets={facets} repositoryNames={{}} />);
    const min = screen.getByLabelText("Minimum score");
    await userEvent.type(min, "40");
    fireEvent.blur(min);
    expect(replace).toHaveBeenLastCalledWith(
      "/findings?sort=score&classification=abandoned&scoreMin=40",
      { scroll: false },
    );
    await userEvent.click(screen.getByRole("button", { name: /clear filters \(1\)/i }));
    expect(replace).toHaveBeenLastCalledWith("/findings?sort=score", { scroll: false });
  });

  it("shows only the requested fields with labelled controls", () => {
    render(<FilterBar fields={["repository", "branch"]} facets={facets} repositoryNames={{}} />);
    expect(screen.getByLabelText("Repository")).toBeInTheDocument();
    expect(screen.getByLabelText("Branch")).toBeInTheDocument();
    expect(screen.queryByLabelText("Risk")).not.toBeInTheDocument();
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- tables & charts

const findingRow: FindingRow = {
  id: "f1",
  key: "checkout.v2",
  flagId: "flag1",
  repositoryId: "r1",
  repositoryName: "acme/web",
  branch: "main",
  repositoryIds: ["r1"],
  branches: ["main"],
  environments: ["production"],
  classification: "unused",
  deterministicClassification: "abandoned",
  overridden: true,
  risk: "high",
  score: 81,
  confidence: 0.8,
  status: "reviewed",
  snoozedUntil: null,
  lastUsageDate: null,
  languages: ["typescript"],
  detectionMethods: ["launchdarkly:variation"],
  referenceCount: 4,
  lastScanAt: NOW.toISOString(),
  lastDetectedAt: NOW.toISOString(),
  recommendedAction: "review_and_remove",
  evaluationCount: null,
};

describe("tables", () => {
  it("renders findings with links, badges and accessible override marker", () => {
    render(<FindingsTable rows={[findingRow]} now={NOW} />);
    const [, row] = screen.getAllByRole("row");
    expect(within(row!).getByRole("link", { name: "checkout.v2" })).toHaveAttribute(
      "href",
      "/findings/f1",
    );
    expect(within(row!).getByText("Unused")).toBeInTheDocument();
    expect(within(row!).getByText("(changed by a person)")).toBeInTheDocument();
    expect(within(row!).getByText("High")).toBeInTheDocument();
    expect(within(row!).getByText("81")).toBeInTheDocument();
    expect(within(row!).getByText("Reviewed")).toBeInTheDocument();
    expect(within(row!).getByText("No usage data")).toBeInTheDocument();
  });

  it("shows an empty state", () => {
    render(<FindingsTable rows={[]} emptyTitle="No findings yet" />);
    expect(screen.getByText("No findings yet")).toBeInTheDocument();
  });

  it("renders flags with repository names", () => {
    const flag: FlagRow = {
      ...findingRow,
      id: "flag1",
      name: "checkout.v2",
      owner: null,
      status: undefined,
      lifecycle: "active",
      flagType: "release",
      evaluationCount: 10,
      lastSeenAt: null,
      lastUsageDate: new Date(NOW.getTime() - 3 * 86_400_000).toISOString(),
    };
    render(<FlagsTable rows={[flag]} now={NOW} repositoryNames={{ r1: "acme/web" }} />);
    expect(screen.getByRole("link", { name: "checkout.v2" })).toHaveAttribute(
      "href",
      "/flags/flag1",
    );
    expect(screen.getByText("acme/web")).toBeInTheDocument();
    expect(screen.getByText("3 days ago")).toBeInTheDocument();
  });

  it("paginates with links that keep the filters", () => {
    render(
      <Pagination
        basePath="/flags"
        params={new URLSearchParams("risk=high")}
        page={2}
        pageCount={3}
        total={60}
        pageSize={25}
      />,
    );
    expect(screen.getByRole("link", { name: /previous/i })).toHaveAttribute(
      "href",
      "/flags?risk=high",
    );
    expect(screen.getByRole("link", { name: /next/i })).toHaveAttribute(
      "href",
      "/flags?risk=high&page=3",
    );
    expect(screen.getByText("26–50")).toBeInTheDocument();
  });
});

describe("charts", () => {
  const point = (date: string, active: number, abandoned: number): TrendPoint => ({
    date,
    total: active + abandoned,
    cleanupOpportunities: abandoned,
    byClassification: { active, possibly_stale: 0, abandoned, unused: 0, high_risk: 0, unknown: 0 },
  });

  it("shows a placeholder before any completed scan", () => {
    render(<TrendChart points={[point("2026-06-29", 0, 0), point("2026-06-30", 0, 0)]} />);
    expect(screen.getByText(/after the first completed scan/i)).toBeInTheDocument();
  });

  it("draws one series per classification with an accessible data table", () => {
    render(<TrendChart points={[point("2026-06-29", 3, 1), point("2026-06-30", 4, 2)]} />);
    expect(screen.getByRole("img", { name: /flag classifications per day/i })).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(within(table).getByRole("rowheader", { name: "2026-06-30" })).toBeInTheDocument();
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((c) => c.textContent),
    ).toEqual(["Date", "Active", "Possibly Stale", "Abandoned", "Unused", "High Risk"]);
  });

  it("links each distribution row to the filtered flag list", () => {
    render(
      <ClassificationDistribution
        counts={{ active: 6, possibly_stale: 2, abandoned: 2, unused: 0, high_risk: 0, unknown: 0 }}
        total={10}
      />,
    );
    const link = screen.getByRole("link", { name: /abandoned/i });
    expect(link).toHaveAttribute("href", "/flags?classification=abandoned");
    expect(link).toHaveTextContent("20%");
  });
});

describe("evidence", () => {
  it("renders the timeline, evidence groups, score breakdown and AI placeholder", () => {
    render(
      <>
        <EvidenceTimeline
          events={[
            { at: NOW.toISOString(), kind: "decision", title: "Cleanup approved", detail: "Go" },
          ]}
        />
        <EvidenceList
          items={[
            { kind: "usage", label: "Last evaluated", value: "120 days ago" },
            { kind: "code", label: "References", value: 4 },
          ]}
        />
        <ScoreBreakdown
          components={[
            { name: "inactivity", score: 90, weight: 0.3, contribution: 27, available: true },
            { name: "lowUsage", score: 50, weight: 0.15, contribution: 7.5, available: false },
          ]}
        />
        <AiExplanation summary={null} />
      </>,
    );
    expect(screen.getByRole("list", { name: "Evidence timeline" })).toHaveTextContent(
      "Cleanup approved",
    );
    expect(screen.getByText("Usage")).toBeInTheDocument();
    expect(screen.getByText("120 days ago")).toBeInTheDocument();
    expect(screen.getByText("Inactivity")).toBeInTheDocument();
    expect(screen.getByText("(no data, neutral)")).toBeInTheDocument();
    expect(
      screen.getByText(/deterministic analysis above is the source of truth/i),
    ).toBeInTheDocument();
  });

  const analysis = {
    status: "succeeded" as const,
    classification: "active" as const,
    confidence: 0.64,
    riskLevel: "low" as const,
    reasoning: "Recent commits touch this flag.",
    recommendedAction: "keep" as const,
    requiresManualReview: true,
    potentialRisks: ["Mobile clients may lag behind."],
    agreesWithDeterministic: false,
    advisories: ['AI suggested "active"; the deterministic classification "abandoned" stands.'],
    error: null,
    provider: "openai-compatible",
    model: "gpt-test",
    promptVersion: "flag-analysis-v1",
    attempts: 1,
    latencyMs: 900,
    inputTokens: 300,
    outputTokens: 80,
    analyzedAt: NOW.toISOString(),
  };

  it("shows a stored AI opinion, its disagreement, risks and provider metadata", () => {
    render(<AiExplanation summary={null} analysis={analysis} deterministic="abandoned" />);
    expect(screen.getByText("Recent commits touch this flag.")).toBeInTheDocument();
    expect(screen.getByText("64% confident")).toBeInTheDocument();
    expect(
      screen.getByText(/differs from the analysis \(Abandoned\), which stands/),
    ).toBeInTheDocument();
    expect(screen.getByText("Mobile clients may lag behind.")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "AI advisories" })).toHaveTextContent(
      "deterministic classification",
    );
    expect(screen.getByText(/gpt-test via openai-compatible/)).toBeInTheDocument();
  });

  it("explains a failed AI analysis and the deterministic fallback", () => {
    render(
      <AiExplanation
        summary={null}
        analysis={{
          ...analysis,
          status: "failed",
          reasoning: null,
          classification: null,
          error: { kind: "timeout", message: "x" },
        }}
      />,
    );
    expect(
      screen.getByText(
        /AI enrichment was unavailable \(the AI provider timed out\)\. The deterministic analysis above is used instead\./,
      ),
    ).toBeInTheDocument();
  });

  it("labels AI text as advisory", () => {
    render(<AiExplanation summary="Probably safe to remove." />);
    expect(screen.getByText("Probably safe to remove.")).toBeInTheDocument();
    expect(screen.getByText(/advisory only/i)).toBeInTheDocument();
  });
});
