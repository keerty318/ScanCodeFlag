"use client";

import { TriangleAlertIcon } from "lucide-react";
import { useEffect } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { isStalePageError, STALE_PAGE_MESSAGE } from "@/lib/client/call-action";

/** Keeps the app shell visible when a workspace page fails. */
export default function WorkspaceError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  // An action from a page built before a rebuild or deployment: retrying can't help, a reload does.
  if (isStalePageError(error)) {
    return (
      <EmptyState
        icon={TriangleAlertIcon}
        title="Reload the page"
        description={STALE_PAGE_MESSAGE}
        action={<Button onClick={() => window.location.reload()}>Reload</Button>}
      />
    );
  }

  return (
    <EmptyState
      icon={TriangleAlertIcon}
      title="This page failed to load"
      description={`Something went wrong while loading this section.${
        error.digest ? ` Reference: ${error.digest}.` : ""
      }`}
      action={<Button onClick={() => retry()}>Try again</Button>}
    />
  );
}
