"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { updateOrganizationAction } from "@/app/(app)/settings/actions";
import { FormError } from "@/components/forms/form-error";
import { TextField } from "@/components/forms/text-field";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { organizationNameSchema } from "@/domain/organizations/schemas";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

const schema = z.object({ name: organizationNameSchema });
type Values = z.input<typeof schema>;

export function OrganizationSettingsForm() {
  const { organization } = useWorkspace();
  const canManage = useCan("org.manage");
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { name: organization.name } });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    const result = await updateOrganizationAction({ orgId: organization.id, name: values.name });
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    reset({ name: values.name.trim() });
    toast.success("Organization updated");
  });

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Organization settings" className="space-y-4">
      <FormError message={formError} />
      <TextField
        id="org-name"
        label="Organization name"
        readOnly={!canManage}
        description={canManage ? undefined : "Only admins can change organization settings."}
        error={errors.name}
        {...register("name")}
      />
      {canManage && (
        <Button type="submit" disabled={isSubmitting || !isDirty}>
          {isSubmitting && <Spinner />}
          {isSubmitting ? "Saving…" : "Save changes"}
        </Button>
      )}
    </form>
  );
}
