"use client";

import { AlarmClockIcon, CheckCheckIcon, CheckIcon, EyeOffIcon, PencilIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { findingActionAction, overrideClassificationAction } from "@/app/(app)/findings/actions";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { HealthClassification } from "@/domain/dashboard/filters";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { CLEANUP_ELIGIBLE, FINDING_TRANSITIONS, MAX_SNOOZE_DAYS, type FindingActionInput, type FindingStatus } from "@/domain/models/finding";
import { useCan, useWorkspace } from "@/hooks/use-workspace";
import { HEALTH_LABELS } from "@/lib/dashboard/labels";

export interface FindingActionsProps {
  findingId: string;
  flagKey: string;
  status: FindingStatus;
  classification: HealthClassification;
  deterministicClassification: HealthClassification;
  overridden: boolean;
  /** Short impact lines shown in the approval confirmation. */
  impact: string[];
}

const DAY_MS = 24 * 3600 * 1000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Minimum reason length, matching the server schema. */
const MIN_REASON = 3;

function ReasonDialog({
  trigger,
  title,
  description,
  confirmLabel,
  destructive,
  pending,
  onConfirm,
}: {
  trigger: React.ReactNode;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  pending: boolean;
  onConfirm: (reason: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const valid = reason.trim().length >= MIN_REASON;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setReason("");
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="action-reason">Reason</Label>
          <Textarea id="action-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Required. Shown in the history and audit log." />
          <p className="text-muted-foreground text-xs">{reason.trim().length}/500</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            disabled={!valid || pending}
            onClick={async () => {
              if (await onConfirm(reason.trim())) setOpen(false);
            }}
          >
            {pending && <Spinner />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Triage actions for one finding. Shown by permission (findings.manage for
 * triage, cleanup.approve for decisions) and by valid transitions from the
 * current status; the server enforces both again.
 */
export function FindingActions({ findingId, flagKey, status, classification, deterministicClassification, overridden, impact }: FindingActionsProps) {
  const { organization } = useWorkspace();
  const canManage = useCan("findings.manage");
  const canApprove = useCan("cleanup.approve");
  const [pending, startTransition] = useTransition();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [snoozeUntil, setSnoozeUntil] = useState(() => isoDay(new Date(Date.now() + 30 * DAY_MS)));
  const [classifyOpen, setClassifyOpen] = useState(false);
  const [newClassification, setNewClassification] = useState<HealthClassification>(classification);
  const [classifyReason, setClassifyReason] = useState("");

  if (!canManage && !canApprove) {
    return <p className="text-muted-foreground text-sm">You have view-only access. Maintainers and admins can triage findings.</p>;
  }

  const allowed = (target: FindingStatus) => status !== target && FINDING_TRANSITIONS[status].includes(target);
  const eligible = CLEANUP_ELIGIBLE.includes(classification);

  function run(action: FindingActionInput, success: string): Promise<boolean> {
    return new Promise((resolve) => {
      startTransition(async () => {
        const result = await findingActionAction({ orgId: organization.id, findingId, action });
        if (!result.ok) {
          toast.error(result.error.message);
          resolve(false);
          return;
        }
        toast.success(result.data.changed ? success : "No change needed");
        resolve(true);
      });
    });
  }

  const today = new Date();
  const minDay = isoDay(new Date(today.getTime() + DAY_MS));
  const maxDay = isoDay(new Date(today.getTime() + (MAX_SNOOZE_DAYS - 1) * DAY_MS));

  return (
    <div className="flex flex-col gap-2">
      {canManage && allowed("reviewed") && (
        <Button variant="outline" className="justify-start" disabled={pending} onClick={() => run({ action: "review" }, "Marked as reviewed")}>
          <CheckIcon aria-hidden /> Mark reviewed
        </Button>
      )}

      {canManage && allowed("snoozed") && (
        <Dialog open={snoozeOpen} onOpenChange={setSnoozeOpen}>
          <DialogTrigger asChild>
            <Button variant="outline" className="justify-start" disabled={pending}>
              <AlarmClockIcon aria-hidden /> Snooze…
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Snooze {flagKey}</DialogTitle>
              <DialogDescription>The finding is hidden from “Needs attention” until this date, then reopens on the next scan.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap gap-2">
              {[7, 30, 90].map((days) => (
                <Button key={days} variant="outline" size="sm" onClick={() => setSnoozeUntil(isoDay(new Date(Date.now() + days * DAY_MS)))}>
                  {days} days
                </Button>
              ))}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="snooze-until">Snooze until</Label>
              <Input id="snooze-until" type="date" min={minDay} max={maxDay} value={snoozeUntil} onChange={(e) => setSnoozeUntil(e.target.value)} />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setSnoozeOpen(false)}>
                Cancel
              </Button>
              <Button
                disabled={pending || !snoozeUntil || snoozeUntil < minDay || snoozeUntil > maxDay}
                onClick={async () => {
                  if (await run({ action: "snooze", until: `${snoozeUntil}T23:59:59.000Z` }, `Snoozed until ${snoozeUntil}`)) setSnoozeOpen(false);
                }}
              >
                {pending && <Spinner />}
                Snooze
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {canManage && allowed("ignored") && (
        <ReasonDialog
          trigger={
            <Button variant="outline" className="justify-start" disabled={pending}>
              <EyeOffIcon aria-hidden /> Ignore…
            </Button>
          }
          title={`Ignore ${flagKey}?`}
          description="Ignored findings stay hidden across re-scans until someone reopens them. Use this for flags you keep on purpose."
          confirmLabel="Ignore finding"
          pending={pending}
          onConfirm={(reason) => run({ action: "ignore", reason }, "Finding ignored")}
        />
      )}

      {canManage && (
        <Dialog
          open={classifyOpen}
          onOpenChange={(next) => {
            setClassifyOpen(next);
            if (next) {
              setNewClassification(classification);
              setClassifyReason("");
            }
          }}
        >
          <DialogTrigger asChild>
            <Button variant="outline" className="justify-start" disabled={pending}>
              <PencilIcon aria-hidden /> Change classification…
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Change classification</DialogTitle>
              <DialogDescription>
                The analysis classified this flag as <strong>{HEALTH_LABELS[deterministicClassification]}</strong>. Your change is recorded with your reason; the original result is kept and
                re-scans don’t overwrite your change.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-2">
              <Label htmlFor="new-classification">Classification</Label>
              <Select value={newClassification} onValueChange={(v) => setNewClassification(v as HealthClassification)}>
                <SelectTrigger id="new-classification" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HEALTH_CLASSIFICATIONS.map((c) => (
                    <SelectItem key={c} value={c}>
                      {HEALTH_LABELS[c]}
                      {c === deterministicClassification ? " (analysis result)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="classify-reason">Reason</Label>
              <Textarea id="classify-reason" value={classifyReason} onChange={(e) => setClassifyReason(e.target.value)} maxLength={500} placeholder="Required. Why is the analysis wrong?" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setClassifyOpen(false)}>
                Cancel
              </Button>
              <Button
                disabled={pending || classifyReason.trim().length < MIN_REASON || newClassification === classification}
                onClick={() =>
                  startTransition(async () => {
                    const result = await overrideClassificationAction({
                      orgId: organization.id,
                      findingId,
                      override: { classification: newClassification === deterministicClassification ? null : newClassification, reason: classifyReason.trim() },
                    });
                    if (!result.ok) {
                      toast.error(result.error.message);
                      return;
                    }
                    toast.success(`Classification set to ${HEALTH_LABELS[newClassification]}`);
                    setClassifyOpen(false);
                  })
                }
              >
                {pending && <Spinner />}
                Save classification
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {overridden && <p className="text-muted-foreground text-xs">Classification was changed by a person.</p>}

      {canApprove && allowed("approved") && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button className="justify-start" disabled={pending || !eligible} title={eligible ? undefined : "Only Possibly Stale, Abandoned or Unused flags can be approved for cleanup"}>
              <CheckCheckIcon aria-hidden /> Approve cleanup
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Approve cleanup of {flagKey}?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-3">
                  <p>This records your approval. It does not change any code or open a pull request; generating and opening a cleanup PR are separate steps that ask for confirmation again.</p>
                  {impact.length > 0 && (
                    <ul className="list-disc space-y-1 pl-5">
                      {impact.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void run({ action: "approve_cleanup" }, "Cleanup approved")}>Approve cleanup</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {canApprove && allowed("approved") && !eligible && (
        <p className="text-muted-foreground text-xs">Cleanup can be approved for Possibly Stale, Abandoned or Unused flags. Change the classification first if the analysis is wrong.</p>
      )}

      {canApprove && allowed("rejected") && (
        <ReasonDialog
          trigger={
            <Button variant="outline" className="justify-start" disabled={pending}>
              <XIcon aria-hidden /> Reject cleanup…
            </Button>
          }
          title={`Reject cleanup of ${flagKey}?`}
          description="The flag stays in the code. The rejection and your reason are recorded."
          confirmLabel="Reject cleanup"
          destructive
          pending={pending}
          onConfirm={(reason) => run({ action: "reject_cleanup", reason }, "Cleanup rejected")}
        />
      )}

      {canManage && allowed("open") && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" className="justify-start" disabled={pending}>
              <RotateCcwIcon aria-hidden /> Reopen
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reopen this finding?</AlertDialogTitle>
              <AlertDialogDescription>It returns to Open and any cleanup decision or snooze is cleared.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void run({ action: "reopen" }, "Finding reopened")}>Reopen</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
