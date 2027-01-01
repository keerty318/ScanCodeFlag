import { PencilIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { HealthClassification } from "@/domain/dashboard/filters";
import type { RiskLevel } from "@/domain/models/common";
import { FINDING_STATUS_LABELS, type FindingStatus } from "@/domain/models/finding";
import { HEALTH_LABELS, HEALTH_TONES, RISK_LABELS, RISK_TONES } from "@/lib/dashboard/labels";
import { cn } from "@/lib/utils";

export function ClassificationBadge({ classification, overridden = false }: { classification: HealthClassification; overridden?: boolean }) {
  return (
    <Badge variant="outline" className={cn("gap-1 border-transparent", HEALTH_TONES[classification])}>
      {HEALTH_LABELS[classification]}
      {overridden && (
        <>
          <PencilIcon className="size-3" aria-hidden />
          <span className="sr-only">(changed by a person)</span>
        </>
      )}
    </Badge>
  );
}

export function RiskBadge({ risk }: { risk: RiskLevel }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", RISK_TONES[risk])}>
      {RISK_LABELS[risk]}
      <span className="sr-only"> risk</span>
    </Badge>
  );
}

const STATUS_TONES: Record<FindingStatus, string> = {
  open: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  reviewed: "bg-violet-500/15 text-violet-700 dark:text-violet-400",
  ignored: "bg-muted text-muted-foreground",
  snoozed: "bg-muted text-muted-foreground",
  approved: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  rejected: "bg-red-500/15 text-red-700 dark:text-red-400",
  resolved: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
};

export function FindingStatusBadge({ status }: { status: FindingStatus }) {
  return (
    <Badge variant="outline" className={cn("border-transparent", STATUS_TONES[status])}>
      {FINDING_STATUS_LABELS[status]}
    </Badge>
  );
}

/** Score 0–100 with a compact bar; colour rises with the score. */
export function ScoreMeter({ score, className }: { score: number; className?: string }) {
  const tone = score >= 75 ? "bg-red-500" : score >= 50 ? "bg-orange-500" : score >= 25 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <span className="bg-muted h-1.5 w-12 overflow-hidden rounded-full" aria-hidden>
        <span className={cn("block h-full rounded-full", tone)} style={{ width: `${Math.min(100, Math.max(0, score))}%` }} />
      </span>
      <span className="tabular-nums">{Math.round(score)}</span>
    </span>
  );
}
