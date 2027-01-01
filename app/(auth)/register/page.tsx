import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { RegisterForm } from "@/components/auth/register-form";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { getCurrentUser } from "@/lib/auth/current-user";
import { ONBOARDING_PATH, safeRedirectPath } from "@/lib/auth/redirects";

export const metadata: Metadata = { title: "Create account" };

export default async function RegisterPage({ searchParams }: PageProps<"/register">) {
  const { next: rawNext } = await searchParams;
  // New accounts land on onboarding unless they arrived via an invite or deep link.
  const next = safeRedirectPath(typeof rawNext === "string" ? rawNext : null, ONBOARDING_PATH);
  if (await getCurrentUser()) redirect(next);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-xl">Create your account</CardTitle>
        <CardDescription>Start tracking and retiring feature flags with your team.</CardDescription>
      </CardHeader>
      <CardContent>
        <RegisterForm next={next} />
      </CardContent>
      <CardFooter className="text-muted-foreground justify-center text-sm">
        Already have an account?&nbsp;
        <Link
          href={`/login?${new URLSearchParams({ next })}`}
          className="text-foreground font-medium underline-offset-4 hover:underline"
        >
          Sign in
        </Link>
      </CardFooter>
    </Card>
  );
}
