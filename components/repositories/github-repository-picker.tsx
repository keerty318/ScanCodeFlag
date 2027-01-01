"use client";

import { CircleAlertIcon, LockIcon, SearchIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  endGitHubUserSessionAction,
  importGitHubRepositoriesAction,
  listGitHubUserRepositoriesAction,
} from "@/app/(app)/repositories/actions";
import { FormError } from "@/components/forms/form-error";
import { GitHubMark } from "@/components/icons/github-mark";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type {
  AvailableRepository,
  RepositoryImportResult,
} from "@/domain/integrations/integration-service";
import { useWorkspace } from "@/hooks/use-workspace";
import { callAction } from "@/lib/client/call-action";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      items: AvailableRepository[];
      nextPage: number | null;
      total: number | null;
    };

const MAX_SELECTION = 50;

/**
 * The last step of connecting: for the account GitHub authenticated, choose
 * repositories it can access through the GitHub App installation and
 * import them. The server verifies every selected repository again.
 */
export function GitHubRepositoryPicker({ githubLogin }: { githubLogin: string }) {
  const { organization } = useWorkspace();
  const router = useRouter();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failures, setFailures] = useState<Extract<RepositoryImportResult, { status: "failed" }>[]>(
    [],
  );
  const [importing, startImport] = useTransition();
  const [cancelling, startCancel] = useTransition();

  const load = useCallback(
    async (page: number) => {
      const result = await callAction(() =>
        listGitHubUserRepositoriesAction({ orgId: organization.id, page }),
      );
      if (!result.ok) {
        setState({ status: "error", message: result.error.message });
        return;
      }
      setState((prev) => ({
        status: "ready",
        items:
          page > 1 && prev.status === "ready"
            ? [...prev.items, ...result.data.items]
            : result.data.items,
        nextPage: result.data.nextPage,
        total: result.data.totalCount ?? null,
      }));
    },
    [organization.id],
  );

  useEffect(() => {
    let cancelled = false;
    void callAction(() =>
      listGitHubUserRepositoriesAction({ orgId: organization.id, page: 1 }),
    ).then((result) => {
      if (cancelled) return;
      setState(
        result.ok
          ? {
              status: "ready",
              items: result.data.items,
              nextPage: result.data.nextPage,
              total: result.data.totalCount ?? null,
            }
          : { status: "error", message: result.error.message },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [organization.id]);

  function toggle(fullName: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on && next.size < MAX_SELECTION) next.add(fullName);
      else next.delete(fullName);
      return next;
    });
  }

  function importSelected() {
    if (state.status !== "ready") return;
    const repositories = state.items
      .filter((r) => selected.has(r.fullName))
      .map((r) => ({ owner: r.owner, name: r.name }));
    startImport(async () => {
      const result = await callAction(() =>
        importGitHubRepositoriesAction({ orgId: organization.id, repositories }),
      );
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      const results = result.data.results;
      const imported = results.filter((r) => r.status === "imported").length;
      const already = results.filter((r) => r.status === "already_connected").length;
      const failed = results.filter(
        (r): r is Extract<RepositoryImportResult, { status: "failed" }> => r.status === "failed",
      );
      if (imported) toast.success(`${imported} repositor${imported === 1 ? "y" : "ies"} imported.`);
      if (already)
        toast.info(
          `${already} already connected; nothing changed for ${already === 1 ? "it" : "them"}.`,
        );
      if (failed.length)
        toast.error(`${failed.length} couldn't be imported. See the details below.`);
      setFailures(failed);
      setSelected(new Set());
      router.refresh();
    });
  }

  function cancel() {
    startCancel(async () => {
      const result = await callAction(() => endGitHubUserSessionAction({ orgId: organization.id }));
      if (!result.ok) toast.error(result.error.message);
      router.refresh();
    });
  }

  const visible =
    state.status === "ready"
      ? state.items.filter((r) => r.fullName.toLowerCase().includes(filter.trim().toLowerCase()))
      : [];
  const busy = importing || cancelling;

  return (
    <Card aria-labelledby="github-picker-title">
      <CardHeader>
        <CardTitle id="github-picker-title" className="flex items-center gap-2">
          <GitHubMark className="size-4" /> Choose repositories to import
        </CardTitle>
        <CardDescription>
          Signed in to GitHub as <strong className="text-foreground">@{githubLogin}</strong>. Only
          repositories this account can access through the GitHub App are listed. Importing reads
          metadata only; no code is changed and no pull request is opened.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {failures.length > 0 && (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden />
            <AlertDescription>
              <ul className="list-disc pl-5">
                {failures.map((f) => (
                  <li key={f.fullName}>{f.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <>
          <div className="relative">
            <SearchIcon
              className="text-muted-foreground absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
              aria-hidden
            />
            <Input
              aria-label="Filter repositories"
              placeholder="Filter by name"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="pl-8"
            />
          </div>
          <div
            className="max-h-96 space-y-1 overflow-y-auto"
            aria-live="polite"
            aria-busy={state.status === "loading"}
          >
            {state.status === "loading" &&
              Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-12 rounded-md" />)}
            {state.status === "error" && <FormError message={state.message} />}
            {state.status === "ready" && visible.length === 0 && (
              <p className="text-muted-foreground py-8 text-center text-sm">
                {filter
                  ? "No repositories match your filter."
                  : `@${githubLogin} can't access any repositories through the GitHub App installation. Grant access on GitHub with "Manage repository access", then connect again.`}
              </p>
            )}
            {state.status === "ready" && visible.length > 0 && (
              <ul className="space-y-1" aria-label="Repositories you can import">
                {visible.map((repo) => {
                  const inputId = `pick-${repo.externalId}`;
                  const disabled = repo.connected || repo.archived || busy;
                  return (
                    <li
                      key={repo.externalId}
                      className="flex items-center gap-3 rounded-md border px-3 py-2"
                    >
                      <input
                        id={inputId}
                        type="checkbox"
                        className="size-4"
                        checked={repo.connected || selected.has(repo.fullName)}
                        disabled={disabled}
                        onChange={(e) => toggle(repo.fullName, e.target.checked)}
                      />
                      <label htmlFor={inputId} className="min-w-0 flex-1 cursor-pointer">
                        <span className="flex items-center gap-1.5 truncate font-medium">
                          {repo.fullName}
                          {repo.visibility !== "public" && (
                            <LockIcon
                              className="text-muted-foreground size-3.5"
                              aria-label="Private"
                            />
                          )}
                        </span>
                        <span className="text-muted-foreground block truncate text-xs">
                          {[
                            repo.connected ? "Already connected" : null,
                            repo.archived ? "Archived (can't be connected)" : null,
                            `default branch ${repo.defaultBranch}`,
                            repo.primaryLanguage,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
            {state.status === "ready" && state.nextPage && (
              <Button
                variant="ghost"
                className="w-full"
                disabled={loadingMore}
                onClick={async () => {
                  setLoadingMore(true);
                  await load(state.nextPage!);
                  setLoadingMore(false);
                }}
              >
                {loadingMore && <Spinner />} Load more
                {state.total ? ` (${state.items.length} of ${state.total})` : ""}
              </Button>
            )}
          </div>
        </>
      </CardContent>
      <CardFooter className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={cancel} disabled={busy}>
          {cancelling && <Spinner />} Cancel
        </Button>
        <Button onClick={importSelected} disabled={busy || selected.size === 0}>
          {importing && <Spinner />} Import selected repositories
          {selected.size ? ` (${selected.size})` : ""}
        </Button>
      </CardFooter>
    </Card>
  );
}
