"use client";

import { TriangleAlertIcon } from "lucide-react";
import { GitHubMark } from "@/components/icons/github-mark";
import { useTransition } from "react";
import { toast } from "sonner";
import { disconnectGitHubAction, disconnectMyGitHubAccountAction } from "@/app/(app)/repositories/actions";
import { ConnectGitHubDialog } from "@/components/repositories/connect-github-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useCan, useWorkspace } from "@/hooks/use-workspace";
import { formatDate } from "@/lib/format";
import { callAction } from "@/lib/client/call-action";

export type GitHubConnectionState =
  /** Server is missing GitHub App settings: names only, never values (admins see them). */
  | { kind: "not_configured"; missing?: string[]; invalid?: { variable: string; problem: string }[] }
  | { kind: "not_connected" }
  /** Unlinked here, or the App was uninstalled on GitHub. Repositories and history are kept. */
  | { kind: "disconnected"; accountLogin: string }
  /** The installation is suspended on GitHub. */
  | { kind: "suspended"; accountLogin: string }
  | {
      kind: "connected";
      accountLogin: string;
      accountType: string;
      repositorySelection: string;
      /** GitHub login of the person who authorized, when known. */
      authorizedBy?: string | null;
    };

const STATUS_BADGES: Partial<Record<GitHubConnectionState["kind"], { label: string; variant: "secondary" | "destructive" | "outline" }>> = {
  connected: { label: "Connected", variant: "secondary" },
  disconnected: { label: "Disconnected", variant: "outline" },
  suspended: { label: "Suspended", variant: "destructive" },
};

/** This member's own GitHub account (identity verified by GitHub; no token). */
export interface MyGitHubAccount {
  githubLogin: string;
  status: "connected" | "disconnected" | "revoked";
  lastVerifiedAt: string;
}

export function GitHubConnectionCard({
  state,
  hasGitHubSession = false,
  myGitHub = null,
}: {
  state: GitHubConnectionState;
  /** The member just authenticated with GitHub: the repository picker is shown below instead of "Add repositories". */
  hasGitHubSession?: boolean;
  myGitHub?: MyGitHubAccount | null;
}) {
  const { organization } = useWorkspace();
  const canManage = useCan("integrations.manage");
  const canImport = useCan("repositories.import");
  const [pending, startTransition] = useTransition();

  function disconnectMine() {
    startTransition(async () => {
      const result = await callAction(() => disconnectMyGitHubAccountAction({ orgId: organization.id }));
      if (result.ok) toast.success("Your GitHub account was disconnected. Repositories and scan history are unchanged.");
      else toast.error(result.error.message);
    });
  }

  function disconnect() {
    startTransition(async () => {
      const result = await callAction(() => disconnectGitHubAction({ orgId: organization.id }));
      if (result.ok) toast.success(`GitHub disconnected. ${result.data.repositoriesDisconnected} repositories marked disconnected.`);
      else toast.error(result.error.message);
    });
  }

  const badge = STATUS_BADGES[state.kind];
  const canConnect = state.kind === "not_connected" || state.kind === "disconnected" || state.kind === "suspended";

  return (
    <Card>
      <CardHeader className="flex flex-row items-start gap-4">
        <div className="bg-muted grid size-10 shrink-0 place-items-center rounded-lg">
          <GitHubMark className="size-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1.5">
          <CardTitle className="flex flex-wrap items-center gap-2">
            GitHub
            {badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
          </CardTitle>
          <CardDescription>
            {state.kind === "connected" &&
              `Installed on ${state.accountType === "Organization" ? "organization" : "account"} ${state.accountLogin} · ${
                state.repositorySelection === "all" ? "all repositories" : "selected repositories"
              }${state.authorizedBy ? ` · authorized by @${state.authorizedBy}` : ""}`}
            {state.kind === "not_connected" &&
              "Install the GitHub App to choose which repositories this organization can analyse. Access is read-only until a cleanup PR is explicitly approved."}
            {state.kind === "disconnected" &&
              `GitHub (${state.accountLogin}) was disconnected, or the App was uninstalled on GitHub. Scans and pull requests are paused; repositories and history are kept. Reconnect to resume.`}
            {state.kind === "suspended" &&
              `The GitHub App installation on ${state.accountLogin} is suspended. Unsuspend it in GitHub, then reconnect.`}
            {state.kind === "not_configured" && "The GitHub App isn't configured on this server yet."}
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        {state.kind === "not_configured" &&
          (canManage ? (
            <div className="w-full space-y-2 text-sm">
              <p className="text-muted-foreground flex items-center gap-2">
                <TriangleAlertIcon className="size-4" aria-hidden />
                Set these server environment variables (for example in .env.local), then restart the server. See docs/github-setup.md.
              </p>
              {(state.missing?.length ?? 0) > 0 && (
                <div>
                  <p className="font-medium">Missing</p>
                  <ul className="list-disc pl-5 font-mono text-xs" aria-label="Missing GitHub settings">
                    {state.missing!.map((v) => (
                      <li key={v}>{v}</li>
                    ))}
                  </ul>
                </div>
              )}
              {(state.invalid?.length ?? 0) > 0 && (
                <div>
                  <p className="font-medium">Invalid</p>
                  <ul className="list-disc pl-5 text-xs" aria-label="Invalid GitHub settings">
                    {state.invalid!.map((v) => (
                      <li key={v.variable}>
                        <span className="font-mono">{v.variable}</span> {v.problem}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <TriangleAlertIcon className="size-4" aria-hidden />
              Ask an admin to configure it.
            </p>
          ))}
        {canConnect && canManage && <ConnectGitHubDialog triggerLabel={state.kind === "not_connected" ? "Connect GitHub" : "Reconnect GitHub"} />}
        {canConnect && !canManage && (
          <p className="text-muted-foreground text-sm">
            {state.kind === "not_connected" ? "Ask an admin to connect GitHub." : "Ask an admin to reconnect GitHub."}
          </p>
        )}
        {state.kind === "connected" && canImport && (
          <div className="w-full space-y-2 text-sm" aria-label="Your GitHub account">
            {myGitHub?.status === "connected" ? (
              <p>
                Your GitHub account: <strong>@{myGitHub.githubLogin}</strong>{" "}
                <span className="text-muted-foreground">
                  (verified by GitHub {formatDate(myGitHub.lastVerifiedAt)})
                </span>
              </p>
            ) : myGitHub?.status === "revoked" ? (
              <p className="text-amber-700 dark:text-amber-400">
                Your GitHub authorization for @{myGitHub.githubLogin} was revoked or expired on GitHub. Connect again to import repositories.
              </p>
            ) : (
              <p className="text-muted-foreground">You haven&apos;t connected your GitHub account. Repositories you import are the ones your own GitHub account can access.</p>
            )}
            <div className="flex flex-wrap gap-2">
              {!hasGitHubSession && (
                <ConnectGitHubDialog triggerLabel={myGitHub?.status === "connected" ? "Add repositories" : "Connect your GitHub account"} />
              )}
              {myGitHub?.status === "connected" && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="ghost" disabled={pending}>
                      Disconnect my GitHub account
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Disconnect your GitHub account?</AlertDialogTitle>
                      <AlertDialogDescription>
                        @{myGitHub.githubLogin} is unlinked from your account in {organization.name}, and any open GitHub authorization is revoked.
                        Imported repositories, scans and the organization&apos;s GitHub App installation are unchanged.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction onClick={disconnectMine}>Disconnect my account</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </div>
          </div>
        )}
        {state.kind === "connected" && canManage && (
          <>
            <Button variant="outline" asChild>
              <a href="/api/integrations/github/install">Manage repository access</a>
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" disabled={pending}>
                  Disconnect GitHub
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Disconnect GitHub for the whole organization?</AlertDialogTitle>
                  <AlertDialogDescription>
                    All GitHub repositories in {organization.name} will be marked disconnected. Scan history and findings are
                    kept. To fully revoke access, also uninstall the App in GitHub.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={disconnect}>Disconnect</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )}
      </CardContent>
    </Card>
  );
}
