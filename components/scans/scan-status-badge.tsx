import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { SCAN_STAGE_LABELS, type ScanStage, type ScanStatus } from "@/domain/models/scan";
import { cn } from "@/lib/utils";

const STYLES: Record<ScanStatus, string> = {
  pending: "bg-muted text-muted-foreground",
  running: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  partially_completed: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  failed: "bg-red-500/15 text-red-700 dark:text-red-400",
  cancelled: "bg-muted text-muted-foreground",
};

/** Shows the current stage label, styled by coarse status. */
export function ScanStatusBadge({ stage, status }: { stage: ScanStage; status: ScanStatus }) {
  return (
    <Badge variant="outline" className={cn("gap-1.5 border-transparent", STYLES[status])}>
      {status === "running" ? <Spinner className="size-3" /> : <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {SCAN_STAGE_LABELS[stage]}
    </Badge>
  );
}
