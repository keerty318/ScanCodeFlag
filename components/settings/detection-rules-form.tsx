"use client";

import { useState } from "react";
import { toast } from "sonner";
import { updateDetectionRulesAction } from "@/app/(app)/settings/actions";
import { FormError } from "@/components/forms/form-error";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

export interface DetectionRulesValues {
  sdkFunctionNames: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
}

const lines = (text: string) => [
  ...new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  ),
];

/** The organization's detection rules (settings.scanning): applied by every later scan. */
export function DetectionRulesForm({ initial }: { initial: DetectionRulesValues }) {
  const { organization } = useWorkspace();
  const canManage = useCan("org.manage");
  const [functions, setFunctions] = useState(initial.sdkFunctionNames.join("\n"));
  const [include, setInclude] = useState(initial.includeGlobs.join("\n"));
  const [exclude, setExclude] = useState(initial.excludeGlobs.join("\n"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disabled = !canManage || saving;

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSaving(true);
    const result = await updateDetectionRulesAction({
      orgId: organization.id,
      sdkFunctionNames: lines(functions),
      includeGlobs: lines(include),
      excludeGlobs: lines(exclude),
    });
    setSaving(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    toast.success("Detection rules saved. They apply to the next scan.");
  };

  return (
    <form onSubmit={onSubmit} aria-label="Detection rules" className="space-y-4 text-sm">
      <FormError message={error} />
      <div className="space-y-1">
        <Label htmlFor="sdk-functions">Extra flag functions (one per line)</Label>
        <p className="text-muted-foreground">
          Your own helpers that take a flag key as their first argument, e.g. <code>useFlag</code>{" "}
          or <code>flags.isOn</code>.
        </p>
        <Textarea
          id="sdk-functions"
          rows={4}
          value={functions}
          disabled={disabled}
          onChange={(e) => setFunctions(e.target.value)}
          placeholder="useFlag&#10;flags.isOn"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="include-globs">Files to scan (glob patterns, one per line)</Label>
        <Textarea
          id="include-globs"
          rows={4}
          value={include}
          disabled={disabled}
          onChange={(e) => setInclude(e.target.value)}
          className="font-mono text-xs"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="exclude-globs">Files to skip (glob patterns, one per line)</Label>
        <Textarea
          id="exclude-globs"
          rows={4}
          value={exclude}
          disabled={disabled}
          onChange={(e) => setExclude(e.target.value)}
          className="font-mono text-xs"
        />
      </div>
      {canManage ? (
        <Button type="submit" disabled={saving}>
          {saving && <Spinner />}
          {saving ? "Saving…" : "Save detection rules"}
        </Button>
      ) : (
        <p className="text-muted-foreground">Only admins can change detection rules.</p>
      )}
    </form>
  );
}
