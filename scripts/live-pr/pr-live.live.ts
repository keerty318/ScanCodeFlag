// Manual, opt-in test of the real cleanup → pull request flow against ONE disposable repository
// the user explicitly authorized. Production scan pipeline, cleanup service and PR service, with the
// configured GitHub App. Firestore and Storage are in memory (nothing is written to the real
// project), AI is off (no AI calls), and every GitHub write outside the cleanup branch and its pull
// request is refused before it is sent. Never merges. Never prints secrets.
//
//   LIVE_PR_REPO=owner/name LIVE_GITHUB_ALLOW_WRITES=yes LIVE_PR_REPO_IS_DISPOSABLE=yes npm run verify:github-pr-live
//
// Optional: LIVE_PR_SYMBOL=<symbol> picks the finding to remove (default: the strongest one).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { expect, it, vi } from "vitest";
import { IntegrationService } from "@/domain/integrations/integration-service";
import type { RepositoryProvider } from "@/domain/integrations/repository-provider";
import { isCleanupBranch } from "@/domain/pull-requests/body";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { pullRequestIdForPatch } from "@/domain/services/pull-request-service";
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { parsePrivateKey } from "@/lib/integrations/github/config";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";
import { findInstallationForRepository, listAppInstallations } from "@/lib/integrations/github/installations";
import { MemoryDataStore } from "../../tests/support/memory-data-store";
import { MemoryFileStore } from "../../tests/support/memory-file-store";
import { actors, ORG, setup } from "../../tests/support/seed";

let provider: RepositoryProvider;
let store: MemoryDataStore;
vi.mock("@/lib/integrations/registry", () => ({ getRepositoryProvider: () => provider, isProviderConfigured: () => true }));
vi.mock("@/lib/firebase/server/admin-data-store", () => ({ createAdminDataStore: () => store }));

const OUT_DIR = join(tmpdir(), "scancodeflag-live-pr");
const CLEANUP_REF = "(?:scancodeflag|ffm)(?:/|%2F)cleanup-[a-z0-9-]+";

/**
 * fetch that sends GETs, and only these writes for the one authorized repository:
 * installation tokens, git blobs/trees/commits, creating or fast-forwarding a
 * cleanup branch, and opening a pull request from a cleanup branch. Anything
 * else (merges, deletes, writes to other refs or repositories) throws before
 * anything is sent.
 */
function guardedFetch(repo: string) {
  const r = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const calls: { method: string; path: string; status: number }[] = [];
  const refused: string[] = [];
  const allowed = (method: string, path: string, body: Record<string, unknown> | null): boolean => {
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) return true;
    if (method === "POST" && new RegExp(`^/repos/${r}/git/(blobs|trees|commits)$`, "i").test(path)) return true;
    if (method === "POST" && new RegExp(`^/repos/${r}/git/refs$`, "i").test(path)) return typeof body?.ref === "string" && new RegExp(`^refs/heads/${CLEANUP_REF}$`).test(body.ref);
    if (method === "PATCH" && new RegExp(`^/repos/${r}/git/refs/heads/${CLEANUP_REF}$`, "i").test(path)) return body?.force === false;
    if (method === "POST" && new RegExp(`^/repos/${r}/pulls$`, "i").test(path)) return typeof body?.head === "string" && isCleanupBranch(body.head);
    return false;
  };
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      let body: Record<string, unknown> | null = null;
      try {
        body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      if (url.hostname !== "api.github.com" || !allowed(method, url.pathname, body)) {
        refused.push(`${method} ${url.pathname}`);
        throw new Error(`Live harness refused a GitHub write outside the cleanup branch: ${method} ${url.pathname}`);
      }
    }
    const res = await fetch(input, init);
    calls.push({ method, path: url.pathname, status: res.status });
    return res;
  }) as typeof fetch;
  return { impl, calls, refused };
}

it("opens a real cleanup pull request from approved changes only, without touching the base branch", async () => {
  const envFile = join(process.cwd(), ".env.local");
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;
  const fullName = (process.env.LIVE_PR_REPO ?? "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new Error("Set LIVE_PR_REPO=owner/name to the disposable repository you authorized; nothing was sent.");
  if (process.env.LIVE_GITHUB_ALLOW_WRITES !== "yes" || process.env.LIVE_PR_REPO_IS_DISPOSABLE !== "yes") {
    throw new Error("Set LIVE_GITHUB_ALLOW_WRITES=yes and LIVE_PR_REPO_IS_DISPOSABLE=yes to create a real branch, commit and pull request; nothing was sent.");
  }
  const appId = process.env.GITHUB_APP_ID;
  const key = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!appId || !key) throw new Error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be set in .env.local.");

  const net = guardedFetch(fullName);
  const auth = new GitHubAppAuth({ appId, privateKey: parsePrivateKey(key), apiUrl: "https://api.github.com", fetchImpl: net.impl });
  const github = new GitHubRepositoryProvider({ apiUrl: "https://api.github.com", auth, fetchImpl: net.impl });
  provider = github;

  // The repository must be in a (non-suspended) installation of this App. Lookup failures stop here, before any write.
  const installations = await listAppInstallations({ apiUrl: "https://api.github.com", appJwt: auth.appJwt(), fetchImpl: net.impl }).catch((error: unknown) => {
    throw new Error(`${error instanceof Error ? error.message : "Listing the App's installations failed."} No cleanup was attempted.`);
  });
  const installationId = await findInstallationForRepository(installations, fullName, (id, page) => github.listRepositories({ provider: "github", installationId: id }, page));
  if (!installationId) throw new Error(`${fullName} isn't authorized by a non-suspended installation of the GitHub App; nothing was written.`);

  const seeded = setup(() => new Date());
  store = seeded.store;
  const files = new MemoryFileStore();
  const queue = new InMemoryScanQueue();
  const { githubSources } = await import("@/lib/scans");
  const { githubGateway } = await import("@/lib/integrations/git-gateway");
  const services = createDomainServices(store, files, seeded.now, queue, githubSources, githubGateway(store));
  const integrations = new IntegrationService(store, services.repos, services.repositories, () => provider);
  const runner = new ScanRunner(
    // AI off (null service): no AI calls.
    new ScanWorker({ store, repos: services.repos, flags: services.flags, findings: services.findings, ports: defaultPipelinePorts(store, services.repos, githubSources, seeded.now, null, files), logger: new MemoryLogger(), now: seeded.now }),
    queue,
  );
  await integrations.completeGitHubInstallation(actors.admin, ORG, installationId, null);
  const [owner, name] = fullName.split("/") as [string, string];
  const { repositoryId } = await integrations.connectRepository(actors.admin, ORG, { owner, name });
  const repository = (await services.repos.repositories.get(ORG, repositoryId))!;
  const connection = { provider: "github" as const, installationId };
  const repoRef = { owner, name };
  const baseBranch = repository.data.defaultBranch;
  const baseBefore = await github.resolveCommit(connection, repoRef, baseBranch);

  // 1. Real scan of the base branch.
  const { scanId } = await services.scans.start(actors.maintainer, ORG, { repositoryId });
  await queue.drain((job) => runner.runStep(job), 100_000);
  const scan = (await services.repos.scans.get(ORG, scanId))!.data;
  expect(["completed", "partially_completed"]).toContain(scan.status);
  expect(scan.commitSha).toBe(baseBefore);

  // 2. One strong finding (never review-only code).
  const findings = (await services.repos.codeFindings.listAll(ORG, { equals: { scanId }, sort: { field: "confidence", direction: "desc" } }, 5000)).items;
  const wanted = process.env.LIVE_PR_SYMBOL?.trim();
  const target = findings.find((f) => f.data.actionable && f.data.status === "open" && (!wanted || f.data.symbol === wanted));
  if (!target) throw new Error(`No finding with strong evidence${wanted ? ` for "${wanted}"` : ""} in ${fullName}; nothing was written. Add clearly unused code to the disposable repository and run again.`);

  // 3. Proposal (no GitHub write), then explicit acceptance.
  const writesBeforeAccept = net.calls.filter((c) => c.method !== "GET").length;
  const { patchId, status } = await services.codeCleanup.propose(actors.maintainer, ORG, { codeFindingIds: [target.id] });
  expect(status).toBe("ready");
  expect(net.calls.filter((c) => c.method !== "GET").length).toBe(writesBeforeAccept);
  const patch = (await services.repos.patches.get(ORG, patchId))!.data;
  const result = await services.codeCleanup.accept(actors.maintainer, ORG, { patchId, reviewedDiff: true });

  // 4. What GitHub reports, independently of what ScanCodeFlag stored.
  const pr = (await services.repos.pullRequests.get(ORG, pullRequestIdForPatch(patchId)))!.data;
  const remote = pr.externalNumber ? await github.getPullRequest(connection, repoRef, pr.externalNumber) : null;
  const compare = pr.headCommitSha ? await github.compareCommits(connection, repoRef, baseBefore, pr.headCommitSha) : null;
  const baseAfter = await github.resolveCommit(connection, repoRef, baseBranch);
  const pullRequestId = pullRequestIdForPatch(patchId);
  await services.pullRequests.sync(actors.maintainer, ORG, pullRequestId).catch(() => undefined);
  const synced = (await services.repos.pullRequests.get(ORG, pullRequestId))!.data;

  const report = {
    note: "Real GitHub operations against the authorized disposable repository; Firestore and Storage were in memory; AI off; not merged.",
    repository: fullName,
    baseBranch,
    baseCommitBefore: baseBefore,
    baseCommitAfter: baseAfter,
    finding: { id: target.id, kind: target.data.kind, symbol: target.data.symbol, filePath: target.data.filePath, lines: `${target.data.startLine}-${target.data.endLine}` },
    proposal: { patchId, status, files: patch.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })) },
    acceptResult: result,
    stored: { status: synced.status, headBranch: synced.headBranch, headCommitSha: synced.headCommitSha, externalNumber: synced.externalNumber, externalUrl: synced.externalUrl, checks: synced.checks, committedFiles: synced.committedFiles, error: synced.error },
    github: remote && { number: remote.number, url: remote.url, state: remote.state, headBranch: remote.headBranch, baseBranch: remote.baseBranch, headSha: remote.headSha, mergeCommitSha: remote.mergeCommitSha },
    compare,
    calls: net.calls.map((c) => `${c.status} ${c.method} ${c.path}`),
    refusedWrites: net.refused,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  console.log(`Live PR check: ${remote ? `PR #${remote.number} ${remote.url}` : "no pull request"}; report: ${join(OUT_DIR, "report.json")}`);

  expect(net.refused).toEqual([]);
  expect(result).toMatchObject({ status: "open", created: true });
  expect(remote).toMatchObject({ state: "open", baseBranch, headBranch: pr.headBranch });
  expect(remote!.mergeCommitSha ?? null).toBeNull(); // not merged
  expect(isCleanupBranch(pr.headBranch)).toBe(true);
  expect(remote!.headSha).toBe(pr.headCommitSha);
  // The base branch is exactly where it was: nothing was pushed to it.
  expect(baseAfter).toBe(baseBefore);
  // Only the approved file changed, in one commit on top of the analysed commit.
  const approvedPaths = patch.files.filter((f) => f.status === "changed" || f.status === "deleted").map((f) => f.path);
  expect(compare!.files.map((f) => f.path).sort()).toEqual([...approvedPaths].sort());
  expect(approvedPaths).toContain(target.data.filePath);
});
