import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const STATUS: Record<string, { label: string; className: string }> = {
  active: { label: "Connected", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-transparent" },
  disconnected: { label: "Disconnected", className: "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-transparent" },
  archived: { label: "Archived", className: "bg-muted text-muted-foreground border-transparent" },
};

export function RepositoryStatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, className: "" };
  return (
    <Badge variant="outline" className={cn("gap-1.5", s.className)}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {s.label}
    </Badge>
  );
}
