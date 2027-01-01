"use client";

import { RotateCcwIcon, SquareIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { toast } from "sonner";
import { cancelScanAction, retryScanAction } from "@/app/(app)/scans/actions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useCan, useWorkspace } from "@/hooks/use-workspace";
import { canCancel, canRetry, type ScanView } from "@/lib/scans/view";

/** Cancel (active scans) and Retry (failed/cancelled/partial), both confirmed. Maintainers+. */
export function ScanActions({ scan }: { scan: ScanView }) {
  const { organization } = useWorkspace();
  const allowed = useCan("scans.run");
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  if (scan.retriedBy) {
    return (
      <Button variant="outline" asChild>
        <Link href={`/scans/${scan.retriedBy}`}>View retry</Link>
      </Button>
    );
  }
  if (!allowed) return null;

  function cancel() {
    startTransition(async () => {
      const result = await cancelScanAction({ orgId: organization.id, scanId: scan.id });
      if (!result.ok) toast.error(result.error.message);
      else toast.success(result.data.state === "cancelled" ? "Scan cancelled" : "Cancelling: the scan stops after its current step");
    });
  }

  function retry() {
    startTransition(async () => {
      const result = await retryScanAction({ orgId: organization.id, scanId: scan.id });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success("Retry started");
      router.push(`/scans/${result.data.scanId}`);
    });
  }

  return (
    <div className="flex flex-wrap gap-2">
      {canCancel(scan) && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" disabled={pending}>
              {pending ? <Spinner /> : <SquareIcon aria-hidden />}
              Cancel scan
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel this scan?</AlertDialogTitle>
              <AlertDialogDescription>
                A queued scan stops immediately. A running scan finishes its current step, then stops. Findings from
                earlier scans are unaffected.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep running</AlertDialogCancel>
              <AlertDialogAction onClick={cancel}>Cancel scan</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {scan.cancelRequested && scan.status !== "cancelled" && (
        <span className="text-muted-foreground flex items-center gap-2 text-sm">
          <Spinner /> Cancelling…
        </span>
      )}
      {canRetry(scan) && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button disabled={pending}>
              {pending ? <Spinner /> : <RotateCcwIcon aria-hidden />}
              Retry scan
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Retry this scan?</AlertDialogTitle>
              <AlertDialogDescription>
                A new scan of {scan.repositoryFullName} ({scan.branch}) starts from the beginning. This scan stays in the
                history, linked to the new one.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={retry}>Retry scan</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
