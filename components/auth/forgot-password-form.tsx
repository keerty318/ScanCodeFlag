"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useHydrated } from "@/hooks/use-hydrated";
import { MailCheckIcon } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { FormError } from "@/components/forms/form-error";
import { TextField } from "@/components/forms/text-field";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useAuth } from "@/hooks/use-auth";
import { emailCredentialsSchema } from "@/services/auth/auth-service";

const schema = z.object({ email: emailCredentialsSchema.shape.email });
type Values = z.input<typeof schema>;

export function ForgotPasswordForm() {
  const hydrated = useHydrated();
  const { service } = useAuth();
  const [formError, setFormError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { email: "" } });

  const onSubmit = handleSubmit(async ({ email }) => {
    setFormError(null);
    const result = await service.sendPasswordReset(email);
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    setSentTo(email);
  });

  if (sentTo) {
    return (
      <Alert>
        <MailCheckIcon aria-hidden />
        <AlertTitle>Check your inbox</AlertTitle>
        <AlertDescription>
          If an account exists for {sentTo}, we&apos;ve sent a link to reset your password.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <form method="post" onSubmit={onSubmit} noValidate aria-label="Reset password" className="space-y-4">
      <FormError message={formError} />
      <TextField
        id="email"
        label="Work email"
        type="email"
        autoComplete="email"
        error={errors.email}
        {...register("email")}
      />
      <Button type="submit" className="w-full" disabled={isSubmitting || !hydrated}>
        {isSubmitting && <Spinner />}
        {isSubmitting ? "Sending…" : "Send reset link"}
      </Button>
    </form>
  );
}
