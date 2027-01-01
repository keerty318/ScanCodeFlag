import { CheckIcon, CircleAlertIcon, MinusIcon } from "lucide-react";
import { SCAN_STAGE_LABELS, WORK_STAGES, type ScanStage } from "@/domain/models/scan";
import type { ScanView } from "@/lib/scans/view";
import { cn } from "@/lib/utils";

export function ProgressBar({ value, label }: { value: number; label: string }) {
  const rounded = Math.round(value);
  return (
    <div className="bg-muted h-2 overflow-hidden rounded-full" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={rounded}>
      <div className="bg-primary h-full transition-[width] duration-500" style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

type StepState = "done" | "current" | "pending" | "degraded" | "failed" | "skipped";

/** State of each work stage, derived from the scan's current stage and history. */
export function stageStates(scan: Pick<ScanView, "currentStage" | "status" | "degradedStages" | "errors">): Record<(typeof WORK_STAGES)[number], StepState> {
  const order: ScanStage[] = [...WORK_STAGES];
  const failedAt = scan.status === "failed" ? scan.errors.at(-1)?.stage ?? null : null;
  const reached =
    scan.status === "completed" || scan.status === "partially_completed"
      ? order.length
      : order.indexOf(failedAt ?? scan.currentStage);
  const out = {} as Record<(typeof WORK_STAGES)[number], StepState>;
  WORK_STAGES.forEach((stage, i) => {
    let state: StepState = i < reached ? "done" : i === reached ? "current" : "pending";
    if (scan.degradedStages.includes(stage)) state = "degraded";
    if (state === "current" && scan.status === "failed") state = "failed";
    if (state === "current" && scan.status === "cancelled") state = "skipped";
    if (scan.status === "pending") state = "pending";
    out[stage] = state;
  });
  return out;
}

const ICON: Record<StepState, React.ReactNode> = {
  done: <CheckIcon className="size-3.5" aria-hidden />,
  current: <span className="size-2 animate-pulse rounded-full bg-current" aria-hidden />,
  pending: <span className="size-1.5 rounded-full bg-current opacity-40" aria-hidden />,
  degraded: <CircleAlertIcon className="size-3.5" aria-hidden />,
  failed: <CircleAlertIcon className="size-3.5" aria-hidden />,
  skipped: <MinusIcon className="size-3.5" aria-hidden />,
};

const STATE_LABEL: Record<StepState, string> = {
  done: "done",
  current: "in progress",
  pending: "pending",
  degraded: "completed with problems",
  failed: "failed",
  skipped: "not run",
};

export function StageStepper({ scan }: { scan: Pick<ScanView, "currentStage" | "status" | "degradedStages" | "errors"> }) {
  const states = stageStates(scan);
  return (
    <ol className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-label="Scan stages">
      {WORK_STAGES.map((stage) => {
        const state = states[stage];
        return (
          <li
            key={stage}
            aria-current={state === "current" ? "step" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm",
              state === "done" && "border-emerald-500/40 text-emerald-700 dark:text-emerald-400",
              state === "current" && "border-primary text-primary",
              state === "degraded" && "border-amber-500/40 text-amber-700 dark:text-amber-400",
              state === "failed" && "border-red-500/40 text-red-700 dark:text-red-400",
              (state === "pending" || state === "skipped") && "text-muted-foreground",
            )}
          >
            <span className="grid size-5 shrink-0 place-items-center">{ICON[state]}</span>
            <span className="min-w-0">
              <span className="block truncate font-medium">{SCAN_STAGE_LABELS[stage]}</span>
              <span className="sr-only">: {STATE_LABEL[state]}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
