import { SAFETY_BLOCKERS, type SafetyBlocker } from "@/domain/analysis/reasons";
import { FINDING_STATUS_LABELS, type FindingStatus } from "@/domain/models/finding";
import type { HealthClassification } from "@/domain/dashboard/filters";

/**
 * Human-readable consequences of cleaning up a finding, and its evidence
 * timeline. Deterministic: derived only from stored analysis and triage data.
 */

export interface InsightReference {
  filePath: string;
  negated: boolean;
  language: string;
}

export interface InsightUsage {
  windowDays: number;
  evaluationCount: number;
  environments: { name: string; evaluations: number; enabledEvaluations: number; lastEvaluatedAt: string | null }[];
}

export interface InsightFinding {
  risk: "low" | "medium" | "high" | "critical";
  referenceCount: number;
  sourceReferences: readonly InsightReference[];
  usageSummary: InsightUsage | null;
  permanentState: "enabled" | "disabled" | null;
  safetyBlockers: readonly string[];
  automaticCleanupSafe: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const PRODUCTION = /^(prod|production|live)$/i;

export function safetyBlockerMessage(code: string): string {
  return (SAFETY_BLOCKERS as Record<string, string>)[code as SafetyBlocker] ?? code.replace(/_/g, " ").toLowerCase();
}

export function potentialImpact(f: InsightFinding): string[] {
  const out: string[] = [];
  const files = new Set(f.sourceReferences.map((r) => r.filePath)).size;
  const languages = [...new Set(f.sourceReferences.map((r) => r.language))].sort();

  if (f.referenceCount === 0) {
    out.push("No code references: cleanup is limited to retiring the flag in its provider.");
  } else {
    out.push(
      `Cleanup touches ${plural(f.referenceCount, "reference")} in ${plural(files, "file")}${languages.length ? ` (${languages.join(", ")})` : ""}.`,
    );
  }
  if (f.permanentState === "enabled") {
    out.push("Production always serves ON: cleanup keeps the enabled code path and deletes the fallback branch.");
  } else if (f.permanentState === "disabled") {
    out.push("Production always serves OFF: cleanup deletes the guarded feature code and keeps the existing behaviour.");
  }
  const negated = f.sourceReferences.filter((r) => r.negated).length;
  if (negated) out.push(`${plural(negated, "reference")} ${negated === 1 ? "uses" : "use"} the flag negated; the cleanup must keep the correct branch.`);

  if (!f.usageSummary) {
    out.push("No usage data was imported: untracked clients or services may still evaluate this flag.");
  } else {
    const prod = f.usageSummary.environments.filter((e) => PRODUCTION.test(e.name)).reduce((n, e) => n + e.evaluations, 0);
    if (prod > 0 && !f.permanentState) {
      out.push(`Still evaluated in production with mixed values (${prod.toLocaleString("en")} evaluations in ${f.usageSummary.windowDays} days): removal changes live behaviour.`);
    }
    if (f.usageSummary.environments.length > 1) {
      out.push(`Evaluated in ${f.usageSummary.environments.map((e) => e.name).join(", ")}; check every environment before removal.`);
    }
  }
  if (f.risk === "high" || f.risk === "critical") out.push(`Risk is ${f.risk}: review with the flag owner before approving cleanup.`);
  if (!f.automaticCleanupSafe && f.safetyBlockers.length) {
    out.push(`Automatic cleanup is blocked: ${f.safetyBlockers.map((b) => safetyBlockerMessage(b).replace(/\.$/, "")).join("; ")}.`);
  }
  return out;
}

export type TimelineKind = "code" | "usage" | "finding" | "triage" | "decision";

export interface TimelineEvent {
  at: string;
  kind: TimelineKind;
  title: string;
  detail?: string;
}

export interface TimelineInput {
  createdAt: string;
  branch: string;
  referenceCount: number;
  lastDetectedAt: string | null;
  usageSummary: InsightUsage | null;
  status: FindingStatus;
  statusChangedAt: string | null;
  statusReason: string | null;
  snoozedUntil: string | null;
  classificationOverride: { classification: HealthClassification; reason: string; at: string } | null;
  cleanupDecision: { decision: "approved" | "rejected"; reason: string | null; at: string } | null;
  flagFirstSeenAt: string | null;
  classificationLabel: (c: HealthClassification) => string;
}

/** Dated events, newest first. */
export function buildEvidenceTimeline(t: TimelineInput): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  if (t.flagFirstSeenAt) events.push({ at: t.flagFirstSeenAt, kind: "code", title: "Flag first seen" });
  for (const env of t.usageSummary?.environments ?? []) {
    if (env.lastEvaluatedAt) {
      events.push({
        at: env.lastEvaluatedAt,
        kind: "usage",
        title: `Last evaluated in ${env.name}`,
        detail: `${env.evaluations.toLocaleString("en")} evaluations, ${env.enabledEvaluations.toLocaleString("en")} ON`,
      });
    }
  }
  events.push({ at: t.createdAt, kind: "finding", title: "Finding opened" });
  if (t.lastDetectedAt) {
    events.push({ at: t.lastDetectedAt, kind: "code", title: "Last detected in code", detail: `${plural(t.referenceCount, "reference")} on ${t.branch}` });
  }
  // Decisions have their own event; the generic status event covers the rest.
  if (t.statusChangedAt && t.status !== "approved" && t.status !== "rejected") {
    const until = t.status === "snoozed" && t.snoozedUntil ? ` until ${t.snoozedUntil.slice(0, 10)}` : "";
    events.push({ at: t.statusChangedAt, kind: "triage", title: `Marked ${FINDING_STATUS_LABELS[t.status].toLowerCase()}${until}`, detail: t.statusReason ?? undefined });
  }
  if (t.classificationOverride) {
    events.push({
      at: t.classificationOverride.at,
      kind: "triage",
      title: `Classification changed to ${t.classificationLabel(t.classificationOverride.classification)}`,
      detail: t.classificationOverride.reason,
    });
  }
  if (t.cleanupDecision) {
    events.push({
      at: t.cleanupDecision.at,
      kind: "decision",
      title: t.cleanupDecision.decision === "approved" ? "Cleanup approved" : "Cleanup rejected",
      detail: t.cleanupDecision.reason ?? undefined,
    });
  }
  return events.sort((a, b) => b.at.localeCompare(a.at));
}
