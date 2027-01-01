"use client";

import { ShieldIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { setTrackedBranchesAction } from "@/app/(app)/repositories/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useWorkspace } from "@/hooks/use-workspace";

export interface BranchRow {
  name: string;
  commitSha: string;
  protected: boolean;
}

interface BranchesTableProps {
  repositoryId: string;
  defaultBranch: string;
  trackedBranches: string[];
  rows: BranchRow[];
  /** Admin, repository active, and the branch list came from GitHub. */
  editable: boolean;
}

/**
 * Branches of a repository. Admins choose which branches besides the default
 * are scanned; the server checks each one exists on GitHub before saving.
 */
export function BranchesTable({
  repositoryId,
  defaultBranch,
  trackedBranches,
  rows,
  editable,
}: BranchesTableProps) {
  const { organization } = useWorkspace();
  const [selected, setSelected] = useState(() => new Set(trackedBranches));
  const [pending, startTransition] = useTransition();
  const saved = new Set(trackedBranches);
  const dirty = selected.size !== saved.size || [...selected].some((b) => !saved.has(b));

  function toggle(name: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  function save() {
    startTransition(async () => {
      const result = await setTrackedBranchesAction({
        orgId: organization.id,
        repositoryId,
        branches: [...selected],
      });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setSelected(new Set(result.data.trackedBranches));
      toast.success(
        result.data.trackedBranches.length
          ? `Tracking ${result.data.trackedBranches.length + 1} branches`
          : "Tracking the default branch only",
      );
    });
  }

  return (
    <div className="space-y-3">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Branch</TableHead>
            <TableHead>Tracking</TableHead>
            <TableHead className="hidden sm:table-cell">Latest commit</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((branch) => (
            <TableRow key={branch.name}>
              <TableCell className="font-mono text-sm">
                <span className="inline-flex items-center gap-1.5">
                  {branch.name}
                  {branch.protected && (
                    <ShieldIcon className="text-muted-foreground size-3.5" aria-label="Protected" />
                  )}
                </span>
              </TableCell>
              <TableCell>
                {branch.name === defaultBranch ? (
                  <Badge>Default</Badge>
                ) : editable ? (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="accent-primary size-4"
                      checked={selected.has(branch.name)}
                      disabled={pending}
                      onChange={(e) => toggle(branch.name, e.target.checked)}
                      aria-label={`Track ${branch.name}`}
                    />
                    Track
                  </label>
                ) : saved.has(branch.name) ? (
                  <Badge variant="secondary">Tracked</Badge>
                ) : (
                  <span className="text-muted-foreground text-sm">—</span>
                )}
              </TableCell>
              <TableCell className="text-muted-foreground hidden font-mono text-sm sm:table-cell">
                {branch.commitSha ? branch.commitSha.slice(0, 7) : "—"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {editable && (
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            disabled={!dirty || pending}
            onClick={() => setSelected(new Set(trackedBranches))}
          >
            Reset
          </Button>
          <Button disabled={!dirty || pending} onClick={save}>
            {pending && <Spinner />} Save branches
          </Button>
        </div>
      )}
    </div>
  );
}
