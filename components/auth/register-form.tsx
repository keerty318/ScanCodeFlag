"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useHydrated } from "@/hooks/use-hydrated";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { GoogleButton } from "@/components/auth/google-button";
import { FormError } from "@/components/forms/form-error";
import { TextField } from "@/components/forms/text-field";
import { Button } from "@/components/ui/button";
import { FieldGroup, FieldSeparator } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { useAuth } from "@/hooks/use-auth";
import { registrationFormSchema, type AuthUser } from "@/services/auth/auth-service";
import type { Result } from "@/types/common";

type Values = z.input<typeof registrationFormSchema>;

export function RegisterForm({ next }: { next: string }) {
  const hydrated = useHydrated();
  const { service } = useAuth();
  const router = useRouter();
  const [formError, setFormError] = useState<string | null>(null);
  const [googlePending, setGooglePending] = useState(false);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(registrationFormSchema),
    defaultValues: { displayName: "", email: "", password: "", confirmPassword: "" },
  });

  function finish(result: Result<AuthUser>) {
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    toast.success("Account created");
    router.replace(next);
    router.refresh();
  }

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    // The confirmation is checked by the form schema and never leaves the browser.
    finish(
      await service.register({
        displayName: values.displayName,
        email: values.email,
        password: values.password,
      }),
    );
  });

  async function onGoogle() {
    setFormError(null);
    setGooglePending(true);
    try {
      finish(await service.signInWithGoogle());
    } finally {
      setGooglePending(false);
    }
  }

  const busy = isSubmitting || googlePending;

  return (
    <div className="space-y-6">
      <GoogleButton
        onClick={onGoogle}
        pending={googlePending}
        disabled={busy}
        label="Sign up with Google"
      />
      <FieldSeparator>or register with email</FieldSeparator>
      <form method="post" onSubmit={onSubmit} noValidate aria-label="Create account" className="space-y-4">
        <FormError message={formError} />
        <FieldGroup>
          <TextField
            id="displayName"
            label="Full name"
            autoComplete="name"
            error={errors.displayName}
            {...register("displayName")}
          />
          <TextField
            id="email"
            label="Work email"
            type="email"
            autoComplete="email"
            error={errors.email}
            {...register("email")}
          />
          <TextField
            id="password"
            label="Password"
            type="password"
            autoComplete="new-password"
            description="At least 8 characters."
            error={errors.password}
            {...register("password")}
          />
          <TextField
            id="confirmPassword"
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            error={errors.confirmPassword}
            {...register("confirmPassword")}
          />
        </FieldGroup>
        <Button type="submit" className="w-full" disabled={busy || !hydrated}>
          {isSubmitting && <Spinner />}
          {isSubmitting ? "Creating account…" : "Create account"}
        </Button>
      </form>
    </div>
  );
}
