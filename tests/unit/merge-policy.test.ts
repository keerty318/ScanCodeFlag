// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cleanupStatusOf } from "@/domain/cleanup/status";
import type { ProviderPullRequest } from "@/domain/integrations/repository-provider";
import { summarizeChecks } from "@/domain/integrations/repository-provider";
import {
  codeCleanupBranchName,
  committedChangesSection,
  withCommittedChanges,
} from "@/domain/pull-requests/body";
import {
  assessMerge,
  chooseMergeMethod,
  type MergeAssessmentInput,
} from "@/domain/pull-requests/merge-policy";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const remote = (over: Partial<ProviderPullRequest> = {}): ProviderPullRequest => ({
  number: 7,
  url: "https://github.com/acme/web/pull/7",
  state: "open",
  draft: false,
  title: "t",
  headBranch: "scancodeflag/cleanup-s1-p1",
  baseBranch: "main",
  mergeable: true,
  mergeableState: "clean",
  updatedAt: null,
  headSha: HEAD,
  ...over,
});
const input = (over: Partial<MergeAssessmentInput> = {}): MergeAssessmentInput => ({
  kind: "code",
  record: {
    baseBranch: "main",
    headBranch: "scancodeflag/cleanup-s1-p1",
    headCommitSha: HEAD,
    decision: null,
  },
  remote: remote(),
  analysedCommit: BASE,
  targetHead: BASE,
  checks: summarizeChecks([{ name: "test", status: "passed", url: null }]),
  policy: { requirePassingChecks: true, requiredCheckNames: [], allowMergeWithoutChecks: true },
  ...over,
});
const codes = (i: MergeAssessmentInput) => assessMerge(i).blockers.map((b) => b.code);

describe("assessMerge", () => {
  it("is ready only when GitHub's state, the reviewed commit and the policy all agree", () => {
    expect(assessMerge(input())).toEqual({
      ready: true,
      blockers: [],
      noChecks: false,
      requiresNoChecksAck: false,
    });
  });

  it("names every blocker", () => {
    expect(codes(input({ remote: remote({ headSha: "c".repeat(40) }) }))).toEqual([
      "HEAD_MODIFIED",
    ]);
    expect(codes(input({ targetHead: "d".repeat(40) }))).toEqual(["TARGET_MOVED"]);
    expect(codes(input({ remote: remote({ mergeable: false, mergeableState: "dirty" }) }))).toEqual(
      ["NOT_MERGEABLE_DIRTY"],
    );
    expect(codes(input({ remote: remote({ mergeableState: "blocked" }) }))).toEqual([
      "NOT_MERGEABLE_BLOCKED",
    ]);
    expect(codes(input({ remote: remote({ baseBranch: "develop" }) }))).toEqual(["BASE_CHANGED"]);
    expect(
      codes(input({ remote: remote({ state: "closed", mergeable: null, mergeableState: null }) })),
    ).toEqual(["PR_CLOSED"]);
    expect(codes(input({ record: { ...input().record, decision: "declined" } }))).toEqual([
      "DECLINED",
    ]);
    expect(codes(input({ permissions: { contents: "read" } }))).toEqual(["APP_PERMISSION_MISSING"]);
    expect(codes(input({ allowedMethods: [] }))).toEqual(["NO_MERGE_METHOD"]);
    const unknown = assessMerge(
      input({ remote: remote({ mergeable: null, mergeableState: "unknown" }) }),
    );
    expect(unknown.blockers).toEqual([
      expect.objectContaining({ code: "MERGEABILITY_UNKNOWN", transient: true }),
    ]);
  });

  it("applies the check policy", () => {
    const failing = summarizeChecks([{ name: "test", status: "failed", url: null }]);
    expect(
      codes(input({ checks: failing, remote: remote({ mergeableState: "unstable" }) })),
    ).toEqual(["NOT_MERGEABLE_UNSTABLE", "CHECKS_FAILING"]);
    // A permissive policy lets GitHub's own rules decide.
    expect(
      codes(
        input({
          checks: failing,
          remote: remote({ mergeableState: "unstable" }),
          policy: {
            requirePassingChecks: false,
            requiredCheckNames: [],
            allowMergeWithoutChecks: true,
          },
        }),
      ),
    ).toEqual([]);
    expect(
      codes(input({ checks: summarizeChecks([{ name: "test", status: "pending", url: null }]) })),
    ).toEqual(["CHECKS_PENDING"]);
    expect(
      codes(
        input({
          policy: {
            requirePassingChecks: true,
            requiredCheckNames: ["build"],
            allowMergeWithoutChecks: true,
          },
        }),
      ),
    ).toEqual(["REQUIRED_CHECK_MISSING"]);
    const none = assessMerge(input({ checks: summarizeChecks([]) }));
    expect(none).toMatchObject({ ready: true, noChecks: true, requiresNoChecksAck: true });
    expect(
      codes(
        input({
          checks: null,
          policy: {
            requirePassingChecks: true,
            requiredCheckNames: [],
            allowMergeWithoutChecks: false,
          },
        }),
      ),
    ).toEqual(["NO_CHECKS"]);
  });

  it("evaluates required checks over every reported run, not just the 20 shown", () => {
    const runs = Array.from({ length: 30 }, (_, i) => ({
      name: `job-${i}`,
      status: "passed" as const,
      url: null,
    }));
    const checks = summarizeChecks(runs);
    expect(checks.runs).toHaveLength(20);
    expect(
      codes(
        input({
          checks,
          policy: {
            requirePassingChecks: true,
            requiredCheckNames: ["job-29"],
            allowMergeWithoutChecks: true,
          },
        }),
      ),
    ).toEqual([]);
  });

  it("picks a merge method the repository allows", () => {
    expect(chooseMergeMethod(undefined, undefined)).toBe("squash");
    expect(chooseMergeMethod("merge", ["merge", "squash"])).toBe("merge");
    expect(chooseMergeMethod("squash", ["rebase"])).toBe("rebase");
    expect(chooseMergeMethod(undefined, [])).toBeNull();
  });
});

describe("cleanup status", () => {
  it("distinguishes each step and only says merged when the record says so", () => {
    const approved = { status: "approved" as const };
    expect(cleanupStatusOf({ status: "ready" }, null)).toBe("proposed");
    expect(cleanupStatusOf(approved, null)).toBe("accepted");
    expect(cleanupStatusOf(approved, { status: "creating", headCommitSha: HEAD })).toBe(
      "committed",
    );
    expect(cleanupStatusOf(approved, { status: "open" })).toBe("pr_open");
    expect(
      cleanupStatusOf(approved, {
        status: "open",
        mergeableState: "clean",
        checks: { state: "success" },
      }),
    ).toBe("ready_to_merge");
    expect(
      cleanupStatusOf(approved, {
        status: "open",
        mergeableState: "clean",
        checks: { state: "failure" },
      }),
    ).toBe("merge_blocked");
    expect(cleanupStatusOf(approved, { status: "open", mergeableState: "dirty" })).toBe(
      "merge_blocked",
    );
    expect(
      cleanupStatusOf(approved, {
        status: "open",
        mergeableState: "clean",
        mergeError: { code: "X" },
      }),
    ).toBe("merge_blocked");
    expect(cleanupStatusOf(approved, { status: "merged" })).toBe("merged");
    expect(cleanupStatusOf({ status: "rejected" }, { status: "closed" })).toBe("rejected");
  });
});

describe("pull request body", () => {
  it("names the branch after the scan and adds GitHub's committed line counts", () => {
    expect(codeCleanupBranchName("scan_ABC-1", "patch-123456789")).toBe(
      "scancodeflag/cleanup-scan-abc-1-23456789",
    );
    const section = committedChangesSection({
      commitSha: HEAD,
      files: [{ path: "src/a.ts", status: "removed", additions: 0, deletions: 3 }],
      additions: 0,
      deletions: 3,
    });
    expect(section).toContain("1 file(s), +0 / -3 line(s)");
    expect(section).toContain("| `src/a.ts` | deleted | 0 | 3 |");
    expect(withCommittedChanges("## Summary\n\nx\n\n## Evidence\n\ny", section)).toMatch(
      /## Summary[\s\S]*## Committed changes[\s\S]*## Evidence/,
    );
  });
});
