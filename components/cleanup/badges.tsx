import { Badge } from "@/components/ui/badge";
import type { CodeFindingStatus } from "@/domain/models/code-finding";
import type { CleanupStatus } from "@/domain/cleanup/status";
import { CLEANUP_STATUS_LABELS } from "@/lib/cleanup/view";
import { cn } from "@/lib/utils";

const EVIDENCE_TONE = {
  strong: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  moderate: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  weak: "bg-muted text-muted-foreground",
} as const;

export function EvidenceBadge({ evidence, confidence }: { evidence: keyof typeof EVIDENCE_TONE; confidence: number }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", EVIDENCE_TONE[evidence])} title={`Confidence ${Math.round(confidence * 100)}%`}>
      {evidence[0]!.toUpperCase() + evidence.slice(1)} evidence · {Math.round(confidence * 100)}%
    </Badge>
  );
}

export function ActionabilityBadge({ actionable }: { actionable: boolean }) {
  return actionable ? (
    <Badge variant="secondary">Deletion can be proposed</Badge>
  ) : (
    <Badge variant="outline" title="The evidence isn't strong enough for an automatic deletion">
      Review only
    </Badge>
  );
}

const FINDING_STATUS_LABELS: Record<CodeFindingStatus, string> = {
  open: "Open",
  accepted: "Accepted",
  rejected: "Rejected",
  resolved: "Resolved",
};

export function CodeFindingStatusBadge({ status, resolution }: { status: CodeFindingStatus; resolution?: "merged" | "not_detected" | null }) {
  const label = status === "resolved" && resolution === "merged" ? "Removed (merged)" : status === "resolved" && resolution === "not_detected" ? "No longer detected" : FINDING_STATUS_LABELS[status];
  return <Badge variant={status === "open" ? "default" : "outline"}>{label}</Badge>;
}

const CLEANUP_TONE: Record<CleanupStatus, string> = {
  proposed: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  needs_review: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  blocked: "bg-red-500/15 text-red-700 dark:text-red-400",
  accepted: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  committed: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  pr_open: "bg-violet-500/15 text-violet-700 dark:text-violet-400",
  ready_to_merge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  merge_blocked: "bg-red-500/15 text-red-700 dark:text-red-400",
  merged: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  rejected: "bg-muted text-muted-foreground",
  stale: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  failed: "bg-red-500/15 text-red-700 dark:text-red-400",
  closed: "bg-muted text-muted-foreground",
  superseded: "bg-muted text-muted-foreground",
};

export function CleanupStatusBadge({ status }: { status: CleanupStatus }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", CLEANUP_TONE[status])}>
      {CLEANUP_STATUS_LABELS[status]}
    </Badge>
  );
}
