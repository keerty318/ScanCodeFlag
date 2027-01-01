/**
 * Mock GitHub for the end-to-end journey (never real GitHub). Serves the
 * simulated GitHub API (tests/support/simulated-github.ts) over HTTP:
 *
 *   /api/...                               → api.github.com (App JWT, installation tokens, repos, git data, pulls)
 *   /login/oauth/access_token              → github.com OAuth code exchange
 *   /apps/:slug/installations/new?state=…  → the install page: "installs" and redirects back to the app's callback
 *   /login/oauth/authorize?state=…         → user authorization: signs in as ada-gh and redirects back to the callback
 *   POST /__test/merge/:number             → a person merging the PR on GitHub
 *   POST /__test/close/:number             → a person closing the PR on GitHub (no merge)
 *   POST /__test/world                     → failure injection: {"contents":"read"|"write","failPulls":502|null}
 *   GET  /__test/state                     → branches (head, commits on top of the initial commit) and pull requests
 *   GET  /__test/health                    → readiness probe for Playwright
 *
 * The app is pointed here with GITHUB_API_URL / GITHUB_WEB_URL (playwright.config.ts).
 */
import { createServer } from "node:http";
import { INITIAL_SHA, simulatedGitHub } from "../support/simulated-github.ts";

const PORT = Number(process.env.MOCK_GITHUB_PORT ?? 3199);
const APP_URL = process.env.MOCK_GITHUB_APP_URL ?? "http://localhost:3101";

export const E2E_REPOSITORY_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true }),
  "src/index.ts": 'import { formatPrice } from "./money";\nimport { checkout } from "./checkout";\nconsole.log(formatPrice(5), checkout());\n',
  "src/checkout.ts": 'declare function isFeatureEnabled(key: string): boolean;\n\nexport function checkout() {\n  if (isFeatureEnabled("checkout.v2")) {\n    return "new";\n  }\n  return "old";\n}\n',
  "src/money.ts": [
    'import { round, floor } from "./math";',
    "",
    "export function formatPrice(n: number) {",
    "  return `$${round(n)}`;",
    "}",
    "",
    "/** Old helper, no longer used. */",
    "function legacyFormat(n: number) {",
    "  return String(n);",
    "}",
    "",
  ].join("\n"),
  "src/math.ts": "export const round = (n: number) => Math.round(n);\nexport const floor = (n: number) => Math.floor(n);\n",
  "src/orphan.ts": "export function orphan() {\n  return 1;\n}\n",
};

const sim = simulatedGitHub();
/** Successful user-token revocations (DELETE /applications/{client_id}/token): events, so a re-issued token counts again. */
let revocations = 0;
sim.world.repos.get("ada-gh/shop")!.files = { ...E2E_REPOSITORY_FILES };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;

  if (url.pathname === "/__test/health") return void res.writeHead(200).end("ok");
  // What a branch contains now (lets the journey verify the merged code on "GitHub").
  if (url.pathname === "/__test/file" && req.method === "GET") {
    const content = sim.filesOn("ada-gh/shop", url.searchParams.get("branch") ?? "main")[url.searchParams.get("path") ?? ""];
    return void res.writeHead(content === undefined ? 404 : 200, { "content-type": "text/plain" }).end(content ?? "");
  }
  const merge = url.pathname.match(/^\/__test\/merge\/(\d+)$/);
  if (merge && req.method === "POST") {
    sim.mergeOnGitHub(Number(merge[1]));
    return void res.writeHead(200, { "content-type": "application/json" }).end('{"merged":true}');
  }
  const close = url.pathname.match(/^\/__test\/close\/(\d+)$/);
  if (close && req.method === "POST") {
    const pull = sim.world.pulls.find((p) => p.number === Number(close[1]));
    if (pull) pull.state = "closed";
    return void res.writeHead(pull ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ closed: Boolean(pull) }));
  }
  if (url.pathname === "/__test/world" && req.method === "POST") {
    const change = JSON.parse(body ?? "{}") as { contents?: string; failPulls?: number | null };
    if (change.contents) sim.world.permissions.contents = change.contents;
    if (change.failPulls !== undefined) sim.world.failPulls = change.failPulls;
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ contents: sim.world.permissions.contents, failPulls: sim.world.failPulls }));
  }
  if (url.pathname === "/__test/state" && req.method === "GET") {
    // Commits a branch carries on top of the initial commit (first parents), to detect duplicates.
    const depth = (sha: string) => {
      let n = 0;
      for (let at: string | undefined = sha; at && at !== INITIAL_SHA && n < 100; at = sim.world.commits.get(at)?.parents[0]) n++;
      return n;
    };
    const branches = Object.fromEntries([...sim.world.heads].map(([name, head]) => [name, { head, commits: depth(head) }]));
    const pulls = sim.world.pulls.map((p) => ({ number: p.number, head: p.head, state: p.state, merged: p.merged }));
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ branches, pulls, revocations }));
  }
  const install = url.pathname.match(/^\/apps\/[a-z0-9-]+\/installations\/new$/);
  if (install) {
    // The person "installs" the App on ada-gh and authorizes it; GitHub returns to the app's callback.
    const back = new URL(`${APP_URL}/api/integrations/github/callback`);
    back.searchParams.set("installation_id", "111");
    back.searchParams.set("setup_action", "install");
    back.searchParams.set("code", "code-ada");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return void res.writeHead(302, { location: back.toString() }).end();
  }

  if (url.pathname === "/login/oauth/authorize") {
    // GitHub App user authorization: the person signs in as ada-gh and authorizes; GitHub returns to the redirect_uri.
    const back = new URL(url.searchParams.get("redirect_uri") ?? `${APP_URL}/api/integrations/github/callback`);
    back.searchParams.set("code", "code-ada");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return void res.writeHead(302, { location: back.toString() }).end();
  }

  const target = url.pathname.startsWith("/api/") ? `https://api.github.com${url.pathname.slice(4)}${url.search}` : `https://github.com${url.pathname}${url.search}`;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
  const response = await sim.fetchImpl(target, { method: req.method, headers, body });
  if (req.method === "DELETE" && /^\/api\/applications\/[^/]+\/token$/.test(url.pathname) && response.ok) revocations++;
  const text = await response.text();
  res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" }).end(text);
});

server.listen(PORT, () => console.log(`Mock GitHub listening on http://localhost:${PORT}`));
