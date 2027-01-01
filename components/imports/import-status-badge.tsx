import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { USAGE_IMPORT_STATUS_LABELS, type UsageImportStatus } from "@/domain/models/usage-import";
import { cn } from "@/lib/utils";

const STYLES: Record<UsageImportStatus, string> = {
  pending: "bg-muted text-muted-foreground",
  processing: "bg-blue-500/15 text-blue-700 dark:text-blue-400",
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  failed: "bg-red-500/15 text-red-700 dark:text-red-400",
};

export function ImportStatusBadge({ status }: { status: UsageImportStatus }) {
  return (
    <Badge variant="outline" className={cn("gap-1.5 border-transparent", STYLES[status])}>
      {status === "processing" ? <Spinner className="size-3" /> : <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {USAGE_IMPORT_STATUS_LABELS[status]}
    </Badge>
  );
}
