import { potentialImpact, safetyBlockerMessage } from "@/domain/dashboard/finding-insights";
import type { Finding } from "@/domain/models/finding";
import type { Patch } from "@/domain/models/patch";

/**
 * Pull request title and Markdown body. Pure and deterministic. Repository-
 * controlled strings (flag keys, paths) are rendered inside code spans with
 * backticks neutralised, so they can't inject Markdown, links or mentions.
 */

/** GitHub's body limit is 65,536 characters; stay well below it. */
export const MAX_BODY_CHARS = 60_000;
const MAX_FILES_LISTED = 50;

/** Inline code span that can't be broken out of. */
export function code(text: string): string {
  const clean = text.replace(/[\r\n]+/g, " ").replace(/`/g, "ˋ").slice(0, 300);
  return `\`${clean}\``;
}

/** Plain text with Markdown/HTML control characters and @mentions neutralised. */
export function plain(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/([\\`*_[\]#|])/g, "\\$1")
    .replace(/@(?=\w)/g, "@​")
    .slice(0, 500);
}

export function pullRequestTitle(flagKey: string): string {
  const key = flagKey.length > 120 ? `${flagKey.slice(0, 117)}...` : flagKey;
  return `chore(flags): remove stale feature flag ${key}`;
}

export interface PullRequestBodyInput {
  finding: Pick<
    Finding,
    | "flagKey"
    | "healthClassification"
    | "classificationOverride"
    | "score"
    | "confidence"
    | "risk"
    | "reasonCodes"
    | "explanation"
    | "usageSummary"
    | "permanentState"
    | "referenceCount"
    | "sourceReferences"
    | "safetyBlockers"
    | "automaticCleanupSafe"
    | "lastUsageDate"
  >;
  patch: Pick<Patch, "keptValue" | "files" | "summary" | "validation" | "approvedBy"> & Partial<Pick<Patch, "baseCommitSha" | "branch">>;
  repositoryFullName: string;
  baseBranch: string;
  /** Absolute link to the finding, or null when APP_URL isn't configured. */
  findingUrl: string | null;
  findingId: string;
  approvedBy: string;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "never");

export function pullRequestBody(input: PullRequestBodyInput): string {
  const { finding: f, patch } = input;
  const classification = f.classificationOverride?.classification ?? f.healthClassification;
  const changed = patch.files.filter((x) => x.status === "changed");
  const kept = patch.keptValue ? "enabled (ON)" : "disabled (OFF)";
  const out: string[] = [];

  out.push("## Summary", "");
  out.push(
    `Removes the feature flag ${code(f.flagKey)} from ${code(input.repositoryFullName)} (base ${code(input.baseBranch)}). ` +
      `Production has served it as **${kept}** for the whole analysis window, so this change keeps that code path and deletes the branch that never runs.`,
  );
  out.push("", `${changed.length} file(s) changed, +${patch.summary.additions} −${patch.summary.deletions}, ${patch.summary.transformations} transformation(s).`);

  out.push("", "## Removed flag", "");
  out.push(`| | |`, `|---|---|`);
  out.push(`| Flag | ${code(f.flagKey)} |`);
  out.push(`| Kept code path | ${kept} |`);
  out.push(`| Classification | ${plain(classification.replace(/_/g, " "))}${f.classificationOverride ? " (set by a reviewer)" : ""} |`);
  out.push(`| Staleness score | ${Math.round(f.score)} / 100 |`);

  out.push("", "## Files changed", "");
  for (const file of changed.slice(0, MAX_FILES_LISTED)) {
    const imports = file.removedImports.length ? `; removed unused imports ${file.removedImports.slice(0, 10).map(code).join(", ")}` : "";
    out.push(`- ${code(file.path)}: +${file.additions} −${file.deletions}, ${file.transformations.length} transformation(s)${imports}`);
  }
  if (changed.length > MAX_FILES_LISTED) out.push(`- …and ${changed.length - MAX_FILES_LISTED} more`);

  out.push("", "## Evidence", "");
  if (f.usageSummary) {
    out.push(`- Usage: ${f.usageSummary.evaluationCount.toLocaleString("en")} evaluations in the last ${f.usageSummary.windowDays} days; last evaluated ${iso(f.usageSummary.lastEvaluatedAt)}.`);
    for (const env of f.usageSummary.environments.slice(0, 10)) {
      const on = env.evaluations ? pct(env.enabledEvaluations / env.evaluations) : "n/a";
      out.push(`  - ${code(env.name)}: ${env.evaluations.toLocaleString("en")} evaluations, ${on} ON`);
    }
  } else {
    out.push("- Usage: no usage data.");
  }
  out.push(`- Code: ${f.referenceCount} reference(s) in ${new Set(f.sourceReferences.map((r) => r.filePath)).size} file(s).`);
  if (f.reasonCodes.length) out.push(`- Reason codes: ${f.reasonCodes.slice(0, 15).map(code).join(", ")}`);
  out.push("", `> ${plain(f.explanation).slice(0, 1000)}`);

  out.push("", "## Risk assessment", "");
  out.push(`- Risk: **${plain(f.risk)}**; analysis confidence: **${pct(f.confidence)}**.`);
  out.push(`- Automatic cleanup safety checks: ${f.automaticCleanupSafe ? "all passed" : `not all passed (${f.safetyBlockers.map((b) => plain(safetyBlockerMessage(b).replace(/\.$/, ""))).join("; ") || "see finding"})`}.`);
  for (const line of potentialImpact({
    risk: f.risk,
    referenceCount: f.referenceCount,
    sourceReferences: f.sourceReferences,
    usageSummary: f.usageSummary && {
      windowDays: f.usageSummary.windowDays,
      evaluationCount: f.usageSummary.evaluationCount,
      environments: f.usageSummary.environments.map((e) => ({ ...e, lastEvaluatedAt: e.lastEvaluatedAt?.toISOString() ?? null })),
    },
    permanentState: f.permanentState,
    safetyBlockers: [],
    automaticCleanupSafe: true,
  })) {
    out.push(`- ${plain(line)}`);
  }

  out.push("", "## Validation results", "");
  const checks = patch.validation.checks;
  const failed = checks.filter((c) => !c.passed);
  out.push(failed.length ? `**${failed.length} of ${checks.length} checks failed.**` : `All ${checks.length} automated checks passed:`);
  const byCode = new Map<string, number>();
  for (const c of checks.filter((x) => x.passed)) byCode.set(c.code, (byCode.get(c.code) ?? 0) + 1);
  for (const [name, count] of byCode) out.push(`- ✅ ${code(name)} (${count} file${count === 1 ? "" : "s"})`);
  for (const c of failed.slice(0, 20)) out.push(`- ❌ ${code(c.code)} ${code(c.path)}: ${plain(c.message)}`);
  for (const s of patch.validation.skipped ?? []) out.push(`- ⏭️ ${code(s.code)}: ${plain(s.reason)}`);
  out.push("", "Checks: syntax parses, the flag is fully removed, no new identifiers, only removals, and only approved files changed. Please run your CI and tests before merging.");
  if (patch.baseCommitSha) out.push("", `Generated from ${code(patch.baseCommitSha.slice(0, 12))}${patch.branch ? ` on ${code(patch.branch)}` : ""}.`);

  out.push("", "## Rollback guidance", "");
  out.push("- **Before merging:** close this pull request; nothing else changes.");
  out.push("- **After merging:** revert the merge commit (`git revert -m 1 <merge-sha>`, or GitHub's **Revert** button), then redeploy.");
  out.push(`- The flag's configuration in your flag provider is untouched by this PR. Keep it serving ${kept} until this change is deployed everywhere, then retire it.`);

  out.push("", "## Finding", "");
  out.push(input.findingUrl ? `Review the full analysis: ${input.findingUrl}` : `Finding ${code(input.findingId)} in Feature Flag Manager.`);
  out.push("", `<sub>Generated by Feature Flag Manager after explicit approval by a maintainer. Diff approved by a reviewer before this PR was created.</sub>`);

  const body = out.join("\n");
  return body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS - 40)}\n\n…(truncated)` : body;
}

/** `ffm/cleanup-<slug>-<id>`: a valid, unique branch name. */
export function cleanupBranchName(flagKey: string, uniqueId: string): string {
  const slug = flagKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "flag";
  return `ffm/cleanup-${slug}-${uniqueId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}`;
}

export function commitMessage(flagKey: string, findingId: string): string {
  return `chore(flags): remove stale feature flag ${flagKey.replace(/[\r\n]+/g, " ").slice(0, 150)}\n\nKeeps the code path production serves and removes dead branches.\nFinding: ${findingId}\nGenerated by Feature Flag Manager after explicit approval.`;
}

// ---------------------------------------------------------------- code cleanups

export interface CodeCleanupBodyInput {
  title: string;
  repositoryFullName: string;
  baseBranch: string;
  baseCommitSha: string;
  findings: {
    id: string;
    kind: string;
    kindLabel: string;
    filePath: string;
    symbol: string | null;
    startLine: number;
    endLine: number;
    evidence: string;
    confidence: number;
    reasons: { message: string }[];
    risks: string[];
    aiSummary: string | null;
  }[];
  deletions: { path: string; startLine: number; endLine: number; description: string }[];
  deletedFiles: string[];
  changedFiles: string[];
  validation: { checks: { code: string; path: string; passed: boolean; message: string }[]; skipped: { code: string; reason: string }[] };
  /** Absolute app link for each finding id, or null when APP_URL isn't configured. */
  findingUrl: (id: string) => string | null;
  approvedBy: string;
  /** Scan whose analysis produced the findings, and its report page (null without APP_URL). */
  scanId?: string | null;
  reportUrl?: string | null;
}

/** Unique cleanup branch for one accepted proposal of a scan: scancodeflag/cleanup-<scan>-<proposal>. */
/** Branches ScanCodeFlag creates for cleanups (cleanupBranchName / codeCleanupBranchName); nothing else is ever committed to. */
export function isCleanupBranch(name: string): boolean {
  return /^(?:scancodeflag|ffm)\/cleanup-[a-z0-9-]+$/.test(name);
}

export function codeCleanupBranchName(scanId: string | null, patchId: string): string {
  const scan = (scanId ?? "scan").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "scan";
  return `scancodeflag/cleanup-${scan}-${patchId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8)}`;
}

/** "Committed changes" section built from what GitHub reports for the committed diff (never from the proposal). */
export function committedChangesSection(input: { commitSha: string; files: { path: string; status: string; additions: number; deletions: number }[]; additions: number; deletions: number }): string {
  const lines = [
    "## Committed changes",
    "",
    `Commit ${code(input.commitSha.slice(0, 12))}: ${input.files.length} file(s), +${input.additions} / -${input.deletions} line(s) (as reported by GitHub for the committed diff).`,
    "",
    "| File | Change | Added | Deleted |",
    "| --- | --- | ---: | ---: |",
    ...input.files.slice(0, MAX_FILES_LISTED).map((f) => `| ${code(f.path)} | ${f.status === "removed" ? "deleted" : plain(f.status)} | ${f.additions} | ${f.deletions} |`),
  ];
  if (input.files.length > MAX_FILES_LISTED) lines.push("", `…and ${input.files.length - MAX_FILES_LISTED} more file(s).`);
  return lines.join("\n");
}

/** Inserts the committed-changes section before "## Evidence" (or appends it). */
export function withCommittedChanges(body: string, section: string): string {
  const at = body.indexOf("\n## Evidence");
  const next = at === -1 ? `${body}\n\n${section}` : `${body.slice(0, at)}\n${section}\n${body.slice(at)}`;
  return next.length > MAX_BODY_CHARS ? `${next.slice(0, MAX_BODY_CHARS - 40)}\n\n…(truncated)` : next;
}

export function codeCleanupTitle(title: string): string {
  const t = title.replace(/[\r\n]+/g, " ").trim();
  return `chore(cleanup): ${t.length > 150 ? `${t.slice(0, 147)}...` : t}`;
}

export function codeCleanupBody(input: CodeCleanupBodyInput): string {
  const lines: string[] = [
    "## Summary",
    "",
    `Removes code that ScanCodeFlag's static analysis found unused in ${code(input.repositoryFullName)}, as reviewed and accepted in ScanCodeFlag.`,
    `Branched from ${code(input.baseCommitSha.slice(0, 12))} on ${code(input.baseBranch)}: exactly the commit that was analysed.`,
    ...(input.scanId ? [`Scan: ${code(input.scanId)}${input.reportUrl ? ` ([scan report](${input.reportUrl}))` : ""}.`] : []),
    "",
    "## Deletions",
    "",
    ...input.deletions.slice(0, 100).map((d) => `- ${code(`${d.path}:${d.startLine}${d.endLine > d.startLine ? `-${d.endLine}` : ""}`)}: ${plain(d.description)}`),
    ...input.deletedFiles.slice(0, MAX_FILES_LISTED).map((p) => `- ${code(p)}: delete the file`),
    "",
    "## Evidence",
    "",
  ];
  for (const f of input.findings.slice(0, 50)) {
    const url = input.findingUrl(f.id);
    lines.push(`### ${plain(f.kindLabel)}${f.symbol ? `: ${code(f.symbol)}` : ""} in ${code(f.filePath)}`);
    lines.push("", `Evidence: **${plain(f.evidence)}**, confidence ${pct(f.confidence)}.${url ? ` [View in ScanCodeFlag](${url})` : ""}`);
    for (const r of f.reasons.slice(0, 5)) lines.push(`- ${plain(r.message)}`);
    if (f.aiSummary) lines.push("", `AI explanation (advisory): ${plain(f.aiSummary)}`);
    lines.push("");
  }
  const risks = [...new Set(input.findings.flatMap((f) => f.risks))].slice(0, 10);
  lines.push("## Risk assessment", "", ...(risks.length ? risks.map((r) => `- ${plain(r)}`) : ["- No specific risks were identified by the analysis."]), "");
  lines.push("## Validation", "");
  for (const c of input.validation.checks.slice(0, 50)) lines.push(`- ${c.passed ? "✅" : "❌"} ${plain(c.code)}${c.path ? ` (${code(c.path)})` : ""}: ${plain(c.message)}`);
  for (const s of input.validation.skipped) lines.push(`- ⏭️ ${plain(s.code)}: ${plain(s.reason)}`);
  lines.push(
    "",
    "ScanCodeFlag doesn't run the project's tests, linters, type checks or builds (it never executes repository code). CI checks configured for this repository run on this pull request on GitHub, and ScanCodeFlag's merge policy reads their results before merging.",
    "",
    "## Rollback",
    "",
    "Nothing changes until this pull request is merged. After merging, revert the merge commit to restore the removed code.",
    "",
    `Accepted in ScanCodeFlag by ${code(input.approvedBy)}. Generated by ScanCodeFlag; never merged automatically: it is merged only by a person, on GitHub or with an explicit \"Merge\" confirmation in ScanCodeFlag.`,
  );
  const body = lines.join("\n");
  return body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS - 40)}\n\n…(truncated)` : body;
}

export function codeCleanupCommitMessage(title: string, findingIds: readonly string[]): string {
  return `${codeCleanupTitle(title)}\n\nRemoves unused code found by static analysis, after explicit review.\nFindings: ${findingIds.slice(0, 20).join(", ")}\nGenerated by ScanCodeFlag after explicit approval.`;
}
