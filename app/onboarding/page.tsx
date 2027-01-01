import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Brand } from "@/components/layout/brand";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { OnboardingFlow } from "@/components/onboarding/onboarding-flow";
import { Button } from "@/components/ui/button";
import { getOrganizationService } from "@/lib/server/services";
import { DEFAULT_AUTHENTICATED_PATH } from "@/lib/auth/redirects";
import { requireUser } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Get started" };

export default async function OnboardingPage({ searchParams }: PageProps<"/onboarding">) {
  const user = await requireUser();
  const { invite, new: addAnother } = await searchParams;
  const memberships = await getOrganizationService().listMemberships(user.uid);
  // Onboarding is complete once the user belongs to an organization. Only an
  // invite link or an explicit "add organization" (?new=1) keeps them here.
  const hasInvite = typeof invite === "string" && invite.length > 0;
  if (memberships.length > 0 && !hasInvite && addAnother !== "1")
    redirect(DEFAULT_AUTHENTICATED_PATH);

  return (
    <div className="flex min-h-svh flex-col">
      <header className="flex h-14 items-center justify-between border-b px-4 sm:px-6">
        <Brand />
        <div className="flex items-center gap-2">
          {memberships.length > 0 && (
            <Button variant="ghost" size="sm" asChild>
              <Link href="/dashboard">Back to dashboard</Link>
            </Button>
          )}
          <ThemeToggle />
        </div>
      </header>
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-12">
        <h1 className="text-3xl font-semibold tracking-tight">
          {memberships.length ? "Add an organization" : "Set up your workspace"}
        </h1>
        <p className="text-muted-foreground mt-2 mb-8">
          {memberships.length
            ? "Create another organization or join one you've been invited to."
            : "Create an organization for your team, or join one you've been invited to."}
        </p>
        <OnboardingFlow inviteCode={typeof invite === "string" ? invite : ""} email={user.email} />
      </main>
    </div>
  );
}
