"use client";

import { Building2Icon, UserIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { cancelGitHubInstallationChoiceAction, chooseGitHubInstallationAction } from "@/app/(app)/repositories/actions";
import { GitHubMark } from "@/components/icons/github-mark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspace } from "@/hooks/use-workspace";
import { callAction } from "@/lib/client/call-action";

export interface InstallationCandidate {
  id: string;
  accountLogin: string | null;
}

/**
 * The GitHub user who just authorized can access several installations of the
 * App (their own account, organizations). The admin picks the one this
 * organization uses; the server accepts only one of the installations GitHub
 * reported for them, and checks it with GitHub again.
 */
export function GitHubInstallationChooser({ githubLogin, candidates }: { githubLogin: string; candidates: InstallationCandidate[] }) {
  const { organization } = useWorkspace();
  const [pending, startTransition] = useTransition();
  const [choosing, setChoosing] = useState<string | null>(null);

  function choose(id: string) {
    setChoosing(id);
    startTransition(async () => {
      const result = await callAction(() => chooseGitHubInstallationAction({ orgId: organization.id, installationId: id }));
      setChoosing(null);
      if (result.ok) toast.success("GitHub connected. Choose the repositories to import.");
      else toast.error(result.error.message);
    });
  }

  function cancel() {
    startTransition(async () => {
      const result = await callAction(() => cancelGitHubInstallationChoiceAction({ orgId: organization.id }));
      if (!result.ok) toast.error(result.error.message);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GitHubMark className="size-5" /> Choose a GitHub App installation
        </CardTitle>
        <CardDescription>
          Signed in on GitHub as <strong>@{githubLogin}</strong>. The ScanCodeFlag App is installed on several accounts you can access. Choose the one {organization.name}{" "}
          uses; you can import repositories only from that installation.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="divide-y rounded-lg border" aria-label="GitHub App installations">
          {candidates.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-3 p-3">
              <span className="flex items-center gap-2 text-sm">
                {c.accountLogin?.toLowerCase() === githubLogin.toLowerCase() ? <UserIcon className="size-4" aria-hidden /> : <Building2Icon className="size-4" aria-hidden />}
                <span className="font-medium">{c.accountLogin ?? `Installation ${c.id}`}</span>
                {c.accountLogin?.toLowerCase() === githubLogin.toLowerCase() && <span className="text-muted-foreground">(your account)</span>}
              </span>
              <Button size="sm" onClick={() => choose(c.id)} disabled={pending} aria-label={`Use the installation on ${c.accountLogin ?? c.id}`}>
                {choosing === c.id && <Spinner />} Use this installation
              </Button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <a href="/api/integrations/github/install">Install on another account</a>
          </Button>
          <Button variant="ghost" onClick={cancel} disabled={pending}>
            Cancel
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
