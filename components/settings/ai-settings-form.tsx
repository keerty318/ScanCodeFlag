"use client";

import { useState } from "react";
import { toast } from "sonner";
import { updateAiSettingsAction } from "@/app/(app)/settings/actions";
import { FormError } from "@/components/forms/form-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

export interface AiSettingsValues {
  enabled: boolean;
  redactCode: boolean;
  maxFlagsPerScan: number;
  maxCodeFindingsPerScan: number;
}

/** Turns AI explanations on or off. AI only explains deterministic findings; it never decides what is deleted. */
export function AiSettingsForm({
  initial,
  providerConfigured,
  setupText,
  consent = null,
}: {
  initial: AiSettingsValues;
  providerConfigured: boolean;
  /** Server setup steps (variable names only, never values). */
  setupText: string;
  /** The recorded confirmation that code excerpts may be sent (null: none yet). */
  consent?: { grantedAt: string; grantedBy: string } | null;
}) {
  const { organization } = useWorkspace();
  const canManage = useCan("org.manage");
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  // Sending code needs a recorded confirmation; turning redaction back on withdraws it.
  const needsConsent = !values.redactCode && consent === null;
  const dirty = JSON.stringify(values) !== JSON.stringify(initial) || (needsConsent && acknowledged);
  const set = <K extends keyof AiSettingsValues>(key: K, value: AiSettingsValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (needsConsent && !acknowledged) {
      setError("Confirm that code excerpts may be sent to the AI provider, or keep \"Don't send source code\" on.");
      return;
    }
    setSaving(true);
    const result = await updateAiSettingsAction({ orgId: organization.id, ...values, ...(needsConsent ? { acknowledgeCodeSharing: true } : {}) });
    setSaving(false);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    toast.success("AI settings saved");
  };

  const disabled = !canManage || saving;
  return (
    <form onSubmit={onSubmit} aria-label="AI settings" className="space-y-4 text-sm">
      <FormError message={error} />
      <p className={providerConfigured ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400"} role="status">
        {setupText}
        {!providerConfigured && " Until then, explanations stay unavailable even when turned on here; deterministic findings are always kept."}
      </p>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={values.enabled}
          disabled={disabled}
          onChange={(e) => set("enabled", e.target.checked)}
        />
        <span>
          <span className="font-medium">Explain findings with AI</span>
          <span className="text-muted-foreground block">
            Adds a plain-language summary to flags and unused-code findings during scans. Deletions
            still require strong static evidence and your approval.
          </span>
        </span>
      </label>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={values.redactCode}
          disabled={disabled}
          onChange={(e) => set("redactCode", e.target.checked)}
        />
        <span>
          <span className="font-medium">Don&apos;t send source code</span>
          <span className="text-muted-foreground block">
            Only names, file paths and analysis evidence are sent to the AI provider.
          </span>
        </span>
      </label>
      {!values.redactCode && consent && (
        <p className="text-muted-foreground" role="status">
          Code sharing was confirmed by {consent.grantedBy} on {new Date(consent.grantedAt).toLocaleDateString()}. Turning
          &quot;Don&apos;t send source code&quot; back on withdraws it.
        </p>
      )}
      {needsConsent && (
        <label className="flex items-start gap-2 rounded-md border border-amber-500/50 p-3">
          <input
            type="checkbox"
            className="mt-1"
            checked={acknowledged}
            disabled={disabled}
            onChange={(e) => setAcknowledged(e.target.checked)}
            aria-describedby="ai-code-consent-detail"
          />
          <span>
            <span className="font-medium">
              I confirm this organization allows sending excerpts of its private repository code to the AI provider
            </span>
            <span id="ai-code-consent-detail" className="text-muted-foreground block">
              Up to 1,500 characters of the flagged code per unused-code finding and 5 lines per flag, with
              credential-looking values masked first. The provider is the one configured on the server
              (OpenAI by default). Your confirmation is recorded with your name and the date. Until then, no
              code is sent.
            </span>
          </span>
        </label>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="ai-max-flags">Flags explained per scan</Label>
          <Input
            id="ai-max-flags"
            type="number"
            min={1}
            max={500}
            value={values.maxFlagsPerScan}
            disabled={disabled}
            onChange={(e) => set("maxFlagsPerScan", Number(e.target.value))}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ai-max-code">Unused-code findings explained per scan</Label>
          <Input
            id="ai-max-code"
            type="number"
            min={0}
            max={500}
            value={values.maxCodeFindingsPerScan}
            disabled={disabled}
            onChange={(e) => set("maxCodeFindingsPerScan", Number(e.target.value))}
          />
        </div>
      </div>
      {canManage ? (
        <Button type="submit" disabled={saving || !dirty}>
          {saving && <Spinner />}
          {saving ? "Saving…" : "Save AI settings"}
        </Button>
      ) : (
        <p className="text-muted-foreground">Only admins can change AI settings.</p>
      )}
    </form>
  );
}
