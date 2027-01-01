import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

interface MetricCardProps {
  label: string;
  value: number;
  icon: LucideIcon;
  hint?: string;
  href?: string;
  tone?: string;
}

/** A headline number; the whole card links to the matching filtered list. */
export function MetricCard({ label, value, icon: Icon, hint, href, tone }: MetricCardProps) {
  const body = (
    <Card className={cn("h-full gap-2 transition-colors", href && "hover:border-primary/40 hover:bg-muted/40")}>
      <CardHeader className="gap-1">
        <div className="flex items-center justify-between gap-2">
          <CardDescription className="font-medium">{label}</CardDescription>
          <span className={cn("bg-muted grid size-8 place-items-center rounded-lg", tone)} aria-hidden>
            <Icon className="size-4" />
          </span>
        </div>
        <CardTitle className="text-3xl font-semibold tabular-nums">{value.toLocaleString("en")}</CardTitle>
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
      </CardHeader>
    </Card>
  );
  return href ? (
    <Link href={href} className="focus-visible:ring-ring/50 rounded-xl outline-none focus-visible:ring-[3px]" aria-label={`${label}: ${value}`}>
      {body}
    </Link>
  ) : (
    body
  );
}
