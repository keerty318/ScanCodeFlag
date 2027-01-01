import { FlagIcon } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

export function Brand({ href = "/", className }: { href?: string; className?: string }) {
  return (
    <Link href={href} className={cn("flex items-center gap-2 font-semibold", className)}>
      <span className="bg-primary text-primary-foreground grid size-7 shrink-0 place-items-center rounded-md">
        <FlagIcon className="size-4" aria-hidden />
      </span>
      <span className="truncate">Feature Flag Manager</span>
    </Link>
  );
}
