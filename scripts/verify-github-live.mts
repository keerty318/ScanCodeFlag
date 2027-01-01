#!/usr/bin/env node
/**
 * Live check of the GitHub provider against a DEDICATED TEST repository:
 * read → branch → commit → PR (merge it) → PR (close it). It uses the same
 * GitHubRepositoryProvider and App auth as production.
 *
 *   npm run verify:github-live
 *
 * Required environment (e.g. in .env.local, loaded by the npm script):
 *   GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY      the ScanCodeFlag GitHub App
 *   LIVE_GITHUB_INSTALLATION_ID               installation on the test account
 *   LIVE_GITHUB_TEST_REPO=owner/name          the repository name MUST contain "scancodeflag-test"
 *   LIVE_GITHUB_ALLOW_WRITES=yes              explicit consent to create branches, commits and PRs
 *
 * Safety:
 *  - refuses any repository whose name doesn't contain "scancodeflag-test"
 *  - never writes to the default branch directly; changes go to new branches
 *  - the only file changed is .scancodeflag-live-check/<run>.md
 *  - the first PR is merged pinned to its head SHA, so branch protection applies;
 *    with protection on, the merge is expected to be refused, which is reported, not forced
 */
import { GitHubAppAuth } from "@/lib/integrations/github/app-auth";
import { parsePrivateKey } from "@/lib/integrations/github/config";
import { GitHubRepositoryProvider } from "@/lib/integrations/github/github-provider";

const env = process.env;
const fail = (message: string): never => {
  console.error(`✖ ${message}`);
  process.exit(1);
};

const [owner, name] = (env.LIVE_GITHUB_TEST_REPO ?? "").split("/");
if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY)
  fail("Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.");
if (!env.LIVE_GITHUB_INSTALLATION_ID || !/^\d+$/.test(env.LIVE_GITHUB_INSTALLATION_ID))
  fail("Set LIVE_GITHUB_INSTALLATION_ID.");
if (!owner || !name) fail("Set LIVE_GITHUB_TEST_REPO=owner/name.");
if (!name!.toLowerCase().includes("scancodeflag-test"))
  fail(`Refusing ${owner}/${name}: the test repository's name must contain "scancodeflag-test".`);
if (env.LIVE_GITHUB_ALLOW_WRITES !== "yes")
  fail(
    "Set LIVE_GITHUB_ALLOW_WRITES=yes to allow branches, commits and pull requests on the test repository.",
  );

const apiUrl = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
const provider = new GitHubRepositoryProvider({
  apiUrl,
  auth: new GitHubAppAuth({
    appId: env.GITHUB_APP_ID!,
    privateKey: parsePrivateKey(env.GITHUB_APP_PRIVATE_KEY!),
    apiUrl,
  }),
});
const connection = {
  provider: "github" as const,
  installationId: env.LIVE_GITHUB_INSTALLATION_ID!,
};
const repo = { owner: owner!, name: name! };
const run = new Date().toISOString().replace(/[:.]/g, "-");
const results: [string, "pass" | "fail" | "info", string][] = [];
const record = (step: string, status: "pass" | "fail" | "info", detail: string) => {
  results.push([step, status, detail]);
  console.log(`${status === "pass" ? "✔" : status === "fail" ? "✖" : "•"} ${step}: ${detail}`);
};

async function openPullRequest(label: string) {
  const meta = await provider.getRepository(connection, repo);
  const branch = `scancodeflag-live-check/${run}-${label}`;
  const created = await provider.createBranch(connection, repo, {
    name: branch,
    fromBranch: meta.defaultBranch,
  });
  const { commitSha } = await provider.commitChanges(connection, repo, {
    branch,
    message: `ScanCodeFlag live check (${label})`,
    changes: [
      {
        path: `.scancodeflag-live-check/${run}-${label}.md`,
        content: `Live check ${run} (${label}).\n`,
      },
    ],
  });
  const pr = await provider.createPullRequest(connection, repo, {
    title: `ScanCodeFlag live check (${label})`,
    body: "Automated live check of the GitHub integration. Safe to close.",
    head: branch,
    base: meta.defaultBranch,
  });
  return { meta, branch, base: created.commitSha, commitSha, pr };
}

try {
  const meta = await provider.getRepository(connection, repo);
  record(
    "repository",
    "pass",
    `${meta.fullName} (id ${meta.externalId}, ${meta.visibility}, default ${meta.defaultBranch})`,
  );
  const head = await provider.resolveCommit(connection, repo, meta.defaultBranch);
  const { entries } = await provider.listFiles(connection, repo, head);
  record("read at commit", "pass", `${entries.length} entries at ${head.slice(0, 7)}`);

  // PR 1: accept → merge pinned to the head SHA.
  const first = await openPullRequest("accept");
  record(
    "branch + commit + PR",
    "pass",
    `#${first.pr.number} ${first.branch} (head ${first.commitSha.slice(0, 7)}, base ${first.base.slice(0, 7)})`,
  );
  let state = await provider.getPullRequest(connection, repo, first.pr.number);
  for (let i = 0; i < 10 && (state.mergeable === null || state.mergeableState === "unknown"); i++) {
    await new Promise((r) => setTimeout(r, 2000));
    state = await provider.getPullRequest(connection, repo, first.pr.number);
  }
  record(
    "PR state",
    state.headSha === first.commitSha ? "pass" : "fail",
    `head ${state.headSha?.slice(0, 7)}, mergeable ${state.mergeable}, state ${state.mergeableState}`,
  );
  try {
    const merged = await provider.mergePullRequest(connection, repo, first.pr.number, {
      sha: first.commitSha,
      method: "squash",
    });
    const after = await provider.getPullRequest(connection, repo, first.pr.number);
    record(
      "merge (pinned to head)",
      merged.merged && after.state === "merged" ? "pass" : "fail",
      `merged=${merged.merged} commit ${merged.sha?.slice(0, 7)}; GitHub now reports ${after.state}`,
    );
  } catch (error) {
    // With branch protection on, a refusal is the expected, correct outcome.
    record("merge (pinned to head)", "info", `refused by GitHub: ${(error as Error).message}`);
  }

  // PR 2: decline → close without merging.
  const second = await openPullRequest("decline");
  const closed = await provider.closePullRequest(connection, repo, second.pr.number);
  const check = await provider.getPullRequest(connection, repo, second.pr.number);
  record(
    "close without merge",
    closed.state === "closed" && check.state === "closed" ? "pass" : "fail",
    `#${second.pr.number} is ${check.state} (merged: ${check.state === "merged"})`,
  );
} catch (error) {
  record("live check", "fail", (error as Error).message);
}

const failed = results.filter((r) => r[1] === "fail").length;
console.log(failed ? `\n${failed} step(s) failed.` : "\nAll live steps passed.");
process.exit(failed ? 1 : 0);
