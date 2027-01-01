"use client";

import { useState } from "react";
import { toast } from "sonner";
import { updateMergePolicyAction } from "@/app/(app)/settings/actions";
import { FormError } from "@/components/forms/form-error";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

export interface MergePolicyValues {
  requirePassingChecks: boolean;
  allowMergeWithoutChecks: boolean;
  requiredCheckNames: string[];
}

/** What ScanCodeFlag requires before it merges a cleanup pull request (GitHub's branch protection always applies too). */
export function MergePolicyForm({ initial }: { initial: MergePolicyValues }) {
  const { organization } = useWorkspace();
  const canManage = useCan("org.manage");
  const [requirePassing, setRequirePassing] = useState(initial.requirePassingChecks);
  const [allowNone, setAllowNone] = useState(initial.allowMergeWithoutChecks);
  const [names, setNames] = useState(initial.requiredCheckNames.join("\n"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disabled = !canManage || saving;

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSaving(true);
    const requiredCheckNames = [
      ...new Set(
        names
          .split("\n")
          .map((n) => n.trim())
          .filter(Boolean),
      ),
    ];
    const result = await updateMergePolicyAction({
      orgId: organization.id,
      requirePassingChecks: requirePassing,
      allowMergeWithoutChecks: allowNone,
      requiredCheckNames,
    });
    setSaving(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    toast.success("Merge policy saved");
  };

  return (
    <form onSubmit={onSubmit} aria-label="Merge policy" className="space-y-4 text-sm">
      <FormError message={error} />
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={requirePassing}
          disabled={disabled}
          onChange={(e) => setRequirePassing(e.target.checked)}
        />
        <span>
          <span className="font-medium">
            Block merges while CI checks fail or are still running
          </span>
        </span>
      </label>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={allowNone}
          disabled={disabled}
          onChange={(e) => setAllowNone(e.target.checked)}
        />
        <span>
          <span className="font-medium">
            Allow merging when the repository reports no CI checks
          </span>
          <span className="text-muted-foreground block">
            The person merging must confirm it explicitly.
          </span>
        </span>
      </label>
      <div className="space-y-1">
        <Label htmlFor="required-checks">Required checks (one name per line)</Label>
        <Textarea
          id="required-checks"
          rows={3}
          value={names}
          disabled={disabled}
          onChange={(e) => setNames(e.target.value)}
          placeholder="build&#10;test"
        />
      </div>
      {canManage ? (
        <Button type="submit" disabled={saving}>
          {saving && <Spinner />}
          {saving ? "Saving…" : "Save merge policy"}
        </Button>
      ) : (
        <p className="text-muted-foreground">Only admins can change the merge policy.</p>
      )}
    </form>
  );
}
