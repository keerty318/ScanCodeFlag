import { expect, test, type Page } from "@playwright/test";

/**
 * Full user journey against the Firebase Emulator Suite and a local mock of
 * GitHub (tests/e2e/mock-github-server.mts; never real GitHub):
 * register → login → create organization → connect GitHub (App install and
 * authorization) → add a repository → import usage logs → scan it → watch
 * progress → flags → download the CSV report → review an unused-code finding
 * → preview the deletion → accept → pull request on "GitHub" → merged on
 * GitHub by a person → recorded → reject another cleanup (nothing changes) →
 * pull requests → audit log → evaluation.
 *
 * One serial test file sharing one signed-in page, like a real session.
 */

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const user = {
  name: "QA Tester",
  email: `qa-${run}@example.com`,
  password: "correct-horse-battery-9",
};
const orgName = `QA Org ${run}`;
const CSV = [
  "flagKey,timestamp,environment,userOrActorId,enabled,evaluationCount,source",
  `checkout.v2,${new Date(Date.now() - 2 * 86_400_000).toISOString()},production,user-1,true,40,sdk`,
  `checkout.v2,${new Date(Date.now() - 86_400_000).toISOString()},production,user-2,false,10,sdk`,
  `search.beta,${new Date(Date.now() - 86_400_000).toISOString()},staging,user-3,true,5,sdk`,
].join("\n");
const MOCK_GITHUB = `http://localhost:${process.env.E2E_MOCK_GITHUB_PORT ?? 3199}`;
let scanUrl = "";

let page: Page;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(120_000);
});

test.afterAll(async () => {
  await page.close();
});

/**
 * Dev server compiles routes on first visit; navigation can take a while the
 * first time. Waiting for network idle also lets React hydrate before the test
 * types (input typed before hydration would be reset).
 */
async function visit(path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle");
}

test("1. register a new account", async () => {
  await visit("/register");
  const form = page.getByRole("form", { name: "Create account" });
  await form.getByLabel("Full name").fill(user.name);
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password", { exact: true }).fill(user.password);
  await form.getByLabel("Confirm password").fill(user.password);
  await form.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/onboarding/, { timeout: 120_000 });
});

test("2. sign out and log in again", async () => {
  // A fresh session: clear the cookie and sign in through the login form.
  await page.context().clearCookies();
  await visit("/login");
  await expect(page.getByRole("form", { name: "Sign in" })).toBeVisible();
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password").fill(user.password);
  await form.getByRole("button", { name: /sign in/i }).click();
  // No organization yet: signed-in users land in onboarding.
  await expect(page).toHaveURL(/\/onboarding/, { timeout: 120_000 });
});

test("3–4. create an organization and finish onboarding", async () => {
  await page.waitForLoadState("networkidle");
  const form = page.getByRole("form", { name: "Create organization" });
  await form.getByLabel("Organization name").fill(orgName);
  await form.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 120_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
  // A brand-new organization has no data and no demo shortcut: connect a repository.
  await expect(page.getByText("No data to summarize yet")).toBeVisible();
  await expect(page.getByRole("link", { name: /demo/i })).toHaveCount(0);
});

/**
 * Nothing was linked: no GitHub account for this user, no installation for the organization.
 * Scoped to <main>: while React streams a page, a hidden copy of it can sit in <div hidden id="S:…"> under <body>.
 */
async function expectNothingLinked() {
  const main = page.getByRole("main");
  await expect(main.getByText("Connect GitHub to start adding repositories.")).toBeVisible();
  await expect(main.getByText(/Your GitHub account: @/)).toHaveCount(0);
}

/** The callback URL GitHub sent the browser to, kept to check that replaying it is refused. */
let callbackUrl = "";

test("5a. a forged GitHub callback links nothing", async () => {
  await visit("/api/integrations/github/callback?state=forged.signature&code=code-ada");
  await expect(page).toHaveURL(/\/repositories\?github_error=invalid_state/);
  await expect(page.getByRole("main").getByText(/link expired or was tampered with/)).toBeVisible();
  await expectNothingLinked();
});

test("5. connect GitHub through the App installation and add a repository", async () => {
  await visit("/repositories");
  await expect(page.getByRole("main").getByText("Connect GitHub to start adding repositories.")).toBeVisible();
  const onRequest = (r: { url(): string }) => {
    if (r.url().includes("/api/integrations/github/callback?")) callbackUrl = r.url();
  };
  page.on("request", onRequest);
  await page.getByRole("button", { name: "Connect GitHub" }).click();
  // No username, email or password is asked: GitHub authenticates whoever signs in.
  const dialog = page.getByRole("dialog", { name: "Connect your GitHub account" });
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Continue with GitHub" }).click();
  // The mock GitHub "installs" the App, authorizes ada-gh and returns to the verified callback.
  await expect(page).toHaveURL(/\/repositories\?github=connected/, { timeout: 120_000 });
  await expect(page.getByText(/Installed on account ada-gh/).filter({ visible: true }).first()).toBeVisible();
  page.off("request", onRequest);
  // Step 2: only repositories ada-gh can access through the installation, private ones included.
  await expect(page.getByRole("main").getByText(/Signed in to GitHub as/)).toContainText("@ada-gh", { timeout: 60_000 });
  await page.getByLabel(/ada-gh\/shop/).check({ timeout: 60_000 });
  await page.getByRole("button", { name: "Import selected repositories (1)" }).click();
  await expect(page.getByText("1 repository imported.")).toBeVisible({ timeout: 60_000 });
  await visit("/repositories");
  await expect(page.getByRole("link", { name: "shop", exact: true })).toBeVisible();
});

test("5r. replaying GitHub's callback URL is refused (the state works once)", async () => {
  expect(callbackUrl).toContain("state=");
  await visit(callbackUrl);
  await expect(page).toHaveURL(/github_error=invalid_state/);
  // The earlier connection is unaffected.
  await visit("/repositories");
  await expect(page.getByRole("link", { name: "shop", exact: true })).toBeVisible();
});

test("6. import usage logs (CSV upload)", async () => {
  await visit("/imports");
  await page
    .getByLabel("Usage log file")
    .setInputFiles({ name: "usage.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
  await expect(page.getByText(/Imported 3 rows/)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("row", { name: /usage\.csv/ })).toContainText("Completed");
});

test("7–8. scan the repository and watch it complete", async () => {
  await visit("/repositories");
  await page.getByRole("link", { name: "shop", exact: true }).click();
  await page.getByRole("button", { name: "Scan repository" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Start scan" }).click();
  await expect(page).toHaveURL(/\/scans\/[A-Za-z0-9_-]+$/, { timeout: 120_000 });
  scanUrl = page.url();
  await expect(page.getByRole("progressbar", { name: "Scan progress" })).toBeVisible();
  await expect(page.getByText("Current stage: Completed")).toBeVisible({ timeout: 180_000 });
  // The completed scan's server-rendered sections (coverage, unused code) appear after a reload.
  await page.reload({ waitUntil: "load" });
  // Scoped to <main>: while React streams the page, a hidden copy can sit in <div hidden id="S:…"> under <body>.
  await expect(page.getByRole("main").getByText(/Static analysis of 5 of 5 source file\(s\) at this commit \(5 TypeScript\)/)).toBeVisible({ timeout: 60_000 });
  // Every file is accounted for, with the coverage recorded per file.
  await expect(page.getByRole("main").getByText("File coverage")).toBeVisible();
  await expect(page.getByRole("main").getByText("Complete", { exact: true })).toBeVisible();
});

test("9. detected flags come from the scanned code", async () => {
  await visit("/flags");
  await expect(page.getByRole("link", { name: "checkout.v2" })).toBeVisible();
});

test("10. download the CSV report of the scan", async () => {
  // The scan page keeps a live Firestore listener open: wait for the page, not for network idle.
  await page.goto(scanUrl, { waitUntil: "load" });
  await expect(page.getByRole("link", { name: /download csv report/i })).toBeVisible({ timeout: 60_000 });
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: /download csv report/i }).click()]);
  expect(download.suggestedFilename()).toMatch(/^scancodeflag-ada-gh-shop-.*\.csv$/);
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  const csv = Buffer.concat(chunks).toString("utf8");
  expect(csv.replace("﻿", "").split("\r\n")[0]).toBe(
    "scanId,repositoryName,branch,filePath,lineNumber,symbolName,symbolType,isUsed,usageStatus,referenceCount,referencedBy,confidence,deletionRisk,evidence,aiSummary,recommendedAction,reviewStatus,removalStatus",
  );
  expect(csv).toMatch(/,src\/money\.ts,8,legacyFormat,function,false,confirmed_unused,/);
  // Retained items are listed too.
  expect(csv).toMatch(/,src\/money\.ts,\d+,formatPrice,function,true,referenced,/);
});

test("11–12. review an unused-code finding and preview the deletion (GitHub unchanged)", async () => {
  await visit("/cleanup");
  await page.getByRole("link", { name: /Unused function or constant: legacyFormat/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: /legacyFormat/ })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/nothing in the module refers to it/).first()).toBeVisible();
  await expect(page.getByText(/Strong evidence/)).toBeVisible();
  await page.getByRole("button", { name: "Preview deletion" }).click();
  await expect(page.getByText("Proposed", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Delete the unused declaration "legacyFormat" \(lines 8–10\)/)).toBeVisible();
  await expect(page.getByRole("table", { name: "Changes to src/money.ts" })).toContainText("function legacyFormat(n: number) {");
});

test("13. accept: a branch, a commit and a pull request on GitHub", async () => {
  await page.getByRole("button", { name: "Accept and create pull request" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("main itself isn't changed");
  await dialog.getByRole("checkbox", { name: /I reviewed every deletion/ }).check();
  await dialog.getByRole("button", { name: /create pull request/i }).click();
  await expect(page.getByText(/Pull request opened on GitHub/)).toBeVisible({ timeout: 120_000 });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByRole("main").getByText("Pull request opened", { exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: /#101 on GitHub/ })).toHaveAttribute("href", "https://github.com/ada-gh/shop/pull/101");
});

test("14. Merge into main from ScanCodeFlag: GitHub merges it, and the merge commit and cleaned main are real", async () => {
  // Not merged yet: refreshing changes nothing.
  await page.getByRole("button", { name: "Refresh from GitHub" }).click();
  await expect(page.getByText("Already up to date with GitHub.")).toBeVisible({ timeout: 60_000 });

  await page.getByRole("link", { name: "Review checks and merge into main" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("#101");
  await expect(page.getByText("No CI checks ran for this pull request.")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/Ready to merge: GitHub reports no conflicts/)).toBeVisible();
  await expect(page.getByText(/1 file\(s\), \+0 \/ -4 line\(s\)/)).toBeVisible();
  await expect(page.getByText("function legacyFormat(n: number) {").first()).toBeVisible();

  await page.getByRole("button", { name: "Merge into main" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("updates main in the actual GitHub repository ada-gh/shop");
  const confirm = dialog.getByRole("button", { name: "Merge into main" });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /I understand this merges/ }).check();
  await dialog.getByRole("checkbox", { name: /No CI checks ran/ }).check();
  await dialog.getByLabel(/Type main to confirm/).fill("main");
  await confirm.click();
  await expect(page.getByText(/GitHub confirmed the merge\./).first()).toBeVisible({ timeout: 60_000 });

  await page.reload({ waitUntil: "load" });
  await expect(page.getByRole("main").getByText(/^Merged into main as [0-9a-f]{7}$/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("main").getByRole("link", { name: "View merge commit on GitHub" })).toHaveAttribute("href", /^https:\/\/github\.com\/ada-gh\/shop\/commit\/[0-9a-f]{40}$/);
  // main on (mock) GitHub now has the cleaned file; untouched code is still there.
  const money = await (await page.request.get(`${MOCK_GITHUB}/__test/file?branch=main&path=src/money.ts`)).text();
  expect(money).toContain("export function formatPrice");
  expect(money).not.toContain("legacyFormat");

  await page.goBack({ waitUntil: "load" });
  await page.reload({ waitUntil: "load" });
  await expect(page.getByText("Removed (merged)").filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
});

test("14b. reject another cleanup: nothing changes on GitHub", async () => {
  await visit("/cleanup");
  await page.getByRole("link", { name: /^Unused file$/ }).first().click();
  await page.getByRole("button", { name: "Preview deletion" }).click();
  await expect(page.getByText("Proposed", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Delete src\/orphan\.ts/)).toBeVisible();
  await page.getByRole("button", { name: /^reject/i }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Nothing was changed in the repository");
  await dialog.getByLabel(/Reason/).fill("Loaded by the deploy script");
  await dialog.getByRole("button", { name: "Reject cleanup" }).click();
  await expect(page.getByText("Rejected. Nothing changed on GitHub.")).toBeVisible({ timeout: 60_000 });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByText(/Rejected: Loaded by the deploy script/).first()).toBeVisible();
});

test("15. the pull request list shows the cleanup pull request", async () => {
  await visit("/pull-requests");
  const row = page.getByRole("row", { name: /legacyFormat/ });
  await expect(row).toContainText("Merged");
  await expect(row).toContainText("#101");
});

test("16. view the audit log", async () => {
  await visit("/audit-log");
  await expect(page.getByRole("heading", { level: 1, name: "Audit Log" })).toBeVisible();
  const table = page.getByRole("table");
  // No auth.login here: the journey's sign-in happened before the user had an
  // organization, and audit logs are organization-scoped (lib/auth/auth-audit.ts).
  for (const action of [
    "organization.created",
    "integration.connected",
    "repository.connected",
    "usage_import.created",
    "scan.requested",
    "code_findings.recorded",
    "report.downloaded",
    "cleanup.proposed",
    "cleanup.accepted",
    "pull_request.opened",
    "pull_request.merged",
    "code_finding.resolved",
    "cleanup.rejected",
  ]) {
    await expect(table.getByText(action, { exact: true }).first(), action).toBeVisible();
  }
});

test("17. view the evaluation (review-based, real data only)", async () => {
  await visit("/evaluation");
  await expect(page.getByRole("heading", { level: 1, name: "Evaluation" })).toBeVisible();
  await expect(page.getByText(/Recall and F1 aren.t measurable/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Review-based metrics" })).toContainText("Avg. scan duration");
});
