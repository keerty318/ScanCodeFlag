import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

interface PaginationProps {
  basePath: string;
  /** Current query string without `page`. */
  params: URLSearchParams;
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
}

function hrefFor(basePath: string, params: URLSearchParams, page: number) {
  const next = new URLSearchParams(params);
  if (page > 1) next.set("page", String(page));
  else next.delete("page");
  const qs = next.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

export function Pagination({ basePath, params, page, pageCount, total, pageSize }: PaginationProps) {
  if (total === 0) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="flex items-center justify-between gap-4 text-sm" aria-label="Pagination">
      <p className="text-muted-foreground">
        Showing <span className="text-foreground font-medium tabular-nums">{from}–{to}</span> of{" "}
        <span className="text-foreground font-medium tabular-nums">{total}</span>
      </p>
      <div className="flex items-center gap-2">
        {page > 1 ? (
          <Button variant="outline" size="sm" asChild>
            <Link href={hrefFor(basePath, params, page - 1)} rel="prev">
              <ChevronLeftIcon aria-hidden /> Previous
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled>
            <ChevronLeftIcon aria-hidden /> Previous
          </Button>
        )}
        <span className="text-muted-foreground tabular-nums">
          Page {page} of {pageCount}
        </span>
        {page < pageCount ? (
          <Button variant="outline" size="sm" asChild>
            <Link href={hrefFor(basePath, params, page + 1)} rel="next">
              Next <ChevronRightIcon aria-hidden />
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled>
            Next <ChevronRightIcon aria-hidden />
          </Button>
        )}
      </div>
    </nav>
  );
}
