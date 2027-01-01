import { GitPullRequestIcon, ScanSearchIcon, ShieldCheckIcon } from "lucide-react";
import Link from "next/link";
import { SiteHeader } from "@/components/layout/site-header";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const PILLARS = [
  {
    icon: ScanSearchIcon,
    title: "Deterministic discovery",
    description:
      "Static analysis finds every flag reference in your code. AI explains the results; it doesn't make the decisions.",
  },
  {
    icon: GitPullRequestIcon,
    title: "Approval-gated cleanup",
    description:
      "Stale flags become cleanup proposals. Pull requests are opened only after a person explicitly approves them.",
  },
  {
    icon: ShieldCheckIcon,
    title: "Built for teams",
    description:
      "Data is isolated per organization, roles are enforced by Security Rules, and sensitive actions are audit-logged.",
  },
] as const;

export default function HomePage() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-16 sm:px-6">
        <section className="max-w-2xl">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
            Keep feature flags from turning into tech debt.
          </h1>
          <p className="text-muted-foreground mt-4 text-lg">
            Automated Feature Flag Manager scans your repositories, tracks flag lifecycles,
            and proposes safe cleanups.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Button asChild size="lg">
              <Link href="/register">Get started</Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/dashboard">Open workspace</Link>
            </Button>
          </div>
        </section>
        <section className="mt-12 grid gap-4 md:grid-cols-3" aria-label="Product principles">
          {PILLARS.map(({ icon: Icon, title, description }) => (
            <Card key={title}>
              <CardHeader>
                <Icon className="text-primary mb-2 size-5" aria-hidden />
                <CardTitle>{title}</CardTitle>
                <CardDescription>{description}</CardDescription>
              </CardHeader>
            </Card>
          ))}
        </section>
      </main>
    </>
  );
}
