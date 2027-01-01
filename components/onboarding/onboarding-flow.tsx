"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Building2Icon, MailOpenIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { acceptInvitationAction, createOrganizationAction } from "@/app/onboarding/actions";
import { FormError } from "@/components/forms/form-error";
import { TextField } from "@/components/forms/text-field";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { acceptInvitationSchema, createOrganizationSchema } from "@/domain/organizations/schemas";

function CreateOrganizationForm() {
  const router = useRouter();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<z.input<typeof createOrganizationSchema>>({
    resolver: zodResolver(createOrganizationSchema),
    defaultValues: { name: "" },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    const result = await createOrganizationAction(values);
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    toast.success("Organization created. You're its admin.");
    router.replace("/dashboard");
    router.refresh();
  });

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Create organization" className="space-y-4">
      <FormError message={formError} />
      <TextField
        id="org-name"
        label="Organization name"
        placeholder="Acme Inc."
        autoComplete="organization"
        description="You can change this later in settings."
        error={errors.name}
        {...register("name")}
      />
      <Button type="submit" disabled={isSubmitting}>
        {isSubmitting && <Spinner />}
        {isSubmitting ? "Creating…" : "Create organization"}
      </Button>
    </form>
  );
}

function JoinOrganizationForm({ initialCode }: { initialCode: string }) {
  const router = useRouter();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<z.input<typeof acceptInvitationSchema>>({
    resolver: zodResolver(acceptInvitationSchema),
    defaultValues: { code: initialCode },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    const result = await acceptInvitationAction(values);
    if (!result.ok) {
      setFormError(result.error.message);
      return;
    }
    toast.success("You've joined the organization.");
    router.replace("/dashboard");
    router.refresh();
  });

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Join organization" className="space-y-4">
      <FormError message={formError} />
      <TextField
        id="invite-code"
        label="Invitation link or code"
        placeholder="https://…/onboarding?invite=…"
        autoComplete="off"
        spellCheck={false}
        description="Ask an organization admin to invite your email address."
        error={errors.code}
        {...register("code")}
      />
      <Button type="submit" disabled={isSubmitting}>
        {isSubmitting && <Spinner />}
        {isSubmitting ? "Joining…" : "Join organization"}
      </Button>
    </form>
  );
}

export function OnboardingFlow({ inviteCode, email }: { inviteCode: string; email: string | null }) {
  return (
    <Tabs defaultValue={inviteCode ? "join" : "create"} className="gap-4">
      <TabsList className="grid w-full grid-cols-2">
        <TabsTrigger value="create">
          <Building2Icon aria-hidden /> Create
        </TabsTrigger>
        <TabsTrigger value="join">
          <MailOpenIcon aria-hidden /> Join with invitation
        </TabsTrigger>
      </TabsList>
      <TabsContent value="create">
        <Card>
          <CardHeader>
            <CardTitle>Create a new organization</CardTitle>
            <CardDescription>You&apos;ll be the admin and can invite your team.</CardDescription>
          </CardHeader>
          <CardContent>
            <CreateOrganizationForm />
          </CardContent>
        </Card>
      </TabsContent>
      <TabsContent value="join">
        <Card>
          <CardHeader>
            <CardTitle>Join an existing organization</CardTitle>
            <CardDescription>
              Invitations are tied to an email address{email ? <> (you&apos;re signed in as {email})</> : null}.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <JoinOrganizationForm initialCode={inviteCode} />
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}
