"use client";

import { RefreshCwIcon, UnplugIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { disconnectRepositoryAction, refreshRepositoryAction } from "@/app/(app)/repositories/actions";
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

export function RepositoryActions({
  repositoryId,
  fullName,
  active,
}: {
  repositoryId: string;
  fullName: string;
  active: boolean;
}) {
  const { organization } = useWorkspace();
  const canRefresh = useCan("scans.run");
  const canManage = useCan("integrations.manage");
  const [pending, startTransition] = useTransition();

  if (!active || (!canRefresh && !canManage)) return null;

  function run(action: () => Promise<{ ok: boolean; error?: { message: string } }>, success: string) {
    startTransition(async () => {
      const result = await action();
      if (result.ok) toast.success(success);
      else toast.error(result.error?.message ?? "Something went wrong.");
    });
  }

  return (
    <div className="flex flex-wrap gap-2">
      {canRefresh && (
        <Button
          variant="outline"
          disabled={pending}
          onClick={() =>
            run(() => refreshRepositoryAction({ orgId: organization.id, repositoryId }), "Repository metadata refreshed")
          }
        >
          {pending ? <Spinner /> : <RefreshCwIcon aria-hidden />}
          Refresh from GitHub
        </Button>
      )}
      {canManage && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" disabled={pending}>
              <UnplugIcon aria-hidden /> Disconnect
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Disconnect {fullName}?</AlertDialogTitle>
              <AlertDialogDescription>
                It won&apos;t be scanned anymore. Its scan history and findings are kept, and you can reconnect it later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() =>
                  run(
                    () => disconnectRepositoryAction({ orgId: organization.id, repositoryId }),
                    `${fullName} disconnected`,
                  )
                }
              >
                Disconnect
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
