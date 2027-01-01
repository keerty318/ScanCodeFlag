"use client";

import { useState } from "react";
import { GitHubMark } from "@/components/icons/github-mark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

/**
 * "Connect your GitHub account": explains what happens, then sends the user to
 * GitHub's own sign-in and authorization. Nothing about the GitHub account is
 * asked here: GitHub authenticates whoever signs in, and the server links that
 * account (as GitHub reports it) to the signed-in FlagGuard user. The user
 * never enters a GitHub password in FlagGuard.
 */
export function ConnectGitHubDialog({ triggerLabel, variant = "default" }: { triggerLabel: string; variant?: "default" | "outline" }) {
  const [open, setOpen] = useState(false);
  const [redirecting, setRedirecting] = useState(false);

  // A full-page navigation to the server route, which signs the state and redirects to GitHub.
  // Not a form submission: the CSP's form-action 'self' would block the redirect chain from ending on github.com.
  function continueWithGitHub() {
    setRedirecting(true);
    window.location.assign(new URL("/api/integrations/github/authorize", window.location.origin).toString());
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setRedirecting(false);
      }}
    >
      <DialogTrigger asChild>
        <Button variant={variant}>
          <GitHubMark className="size-4" /> {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Connect your GitHub account</DialogTitle>
          <DialogDescription>
            GitHub asks you to sign in and authorize ScanCodeFlag. You never enter your GitHub password here.
          </DialogDescription>
        </DialogHeader>
        <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
          <li>Sign in on GitHub with the account you want to use, and authorize ScanCodeFlag.</li>
          <li>If the ScanCodeFlag GitHub App isn&apos;t installed yet, install it on your account or on an organization you manage, and choose its repositories.</li>
          <li>Back here, import the repositories you want to analyse. Only repositories your account and the installation can access are listed.</li>
        </ol>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={redirecting}>
            Cancel
          </Button>
          <Button type="button" onClick={continueWithGitHub} disabled={redirecting}>
            {redirecting ? <Spinner /> : <GitHubMark className="size-4" />} Continue with GitHub
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
