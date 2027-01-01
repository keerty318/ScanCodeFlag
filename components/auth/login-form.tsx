"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useHydrated } from "@/hooks/use-hydrated";
import Link from "next/link";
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
import { emailCredentialsSchema, type AuthUser } from "@/services/auth/auth-service";
import type { Result } from "@/types/common";

type Values = z.input<typeof emailCredentialsSchema>;

export function LoginForm({ next }: { next: string }) {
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
    resolver: zodResolver(emailCredentialsSchema),
    defaultValues: { email: "", password: "" },
  });

  function finish(result: Result<AuthUser>) {
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    toast.success(`Welcome back${result.value.displayName ? `, ${result.value.displayName}` : ""}`);
    router.replace(next);
    router.refresh();
  }

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    finish(await service.signInWithEmail(values));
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
      <GoogleButton onClick={onGoogle} pending={googlePending} disabled={busy} />
      <FieldSeparator>or continue with email</FieldSeparator>
      <form method="post" onSubmit={onSubmit} noValidate aria-label="Sign in" className="space-y-4">
        <FormError message={formError} />
        <FieldGroup>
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
            autoComplete="current-password"
            error={errors.password}
            labelAction={
              <Link
                href="/forgot-password"
                className="text-muted-foreground hover:text-foreground text-sm underline-offset-4 hover:underline"
              >
                Forgot password?
              </Link>
            }
            {...register("password")}
          />
        </FieldGroup>
        <Button type="submit" className="w-full" disabled={busy || !hydrated}>
          {isSubmitting && <Spinner />}
          {isSubmitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </div>
  );
}
