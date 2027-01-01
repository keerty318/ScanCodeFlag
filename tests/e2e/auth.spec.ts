import { expect, test, type Page } from "@playwright/test";

/**
 * Authentication flows against the Firebase Auth + Firestore emulators
 * (run by `npm run test:e2e`; see playwright.config.ts):
 *   register → profile → onboarding → organization → dashboard
 *   logout → login page (Back cannot reveal the dashboard)
 *   login → dashboard, deep links, invalid credentials, refresh, password reset,
 *   Google sign-in (emulator account picker)
 */

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const user = {
  name: "Auth Tester",
  email: `auth-${run}@example.com`,
  password: "correct-horse-battery-7",
};
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? "demo-feature-flags";

let page: Page;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(120_000);
});

test.afterAll(async () => {
  await page.close();
});

/** Waits for hydration so typed input is not reset by React. */
async function visit(path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle");
}

/** Reads users/* from the Firestore emulator (admin access via "Bearer owner"). */
async function findProfile(
  email: string,
): Promise<Record<
  string,
  { stringValue?: string; timestampValue?: string; nullValue?: null }
> | null> {
  const host = process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
  const res = await fetch(
    `http://${host}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users?pageSize=500`,
    {
      headers: { Authorization: "Bearer owner" },
    },
  );
  const body = (await res.json()) as {
    documents?: { fields: Record<string, { stringValue?: string }> }[];
  };
  return (body.documents ?? []).find((d) => d.fields.email?.stringValue === email)?.fields ?? null;
}

async function signOutViaMenu() {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/, { timeout: 60_000 });
}

test("unauthenticated users are sent to /login, keeping the destination", async () => {
  await visit("/dashboard");
  await expect(page).toHaveURL(/\/login\?next=%2Fdashboard$/);
  await visit("/findings/abc123");
  await expect(page).toHaveURL(/\/login\?next=%2Ffindings%2Fabc123$/);
  await expect(page.getByRole("form", { name: "Sign in" })).toBeVisible();
});

test("registration validates input before contacting Firebase", async () => {
  await visit("/register");
  const form = page.getByRole("form", { name: "Create account" });
  await form.getByLabel("Full name").fill(user.name);
  await form.getByLabel("Work email").fill("not-an-email");
  await form.getByLabel("Password", { exact: true }).fill("short");
  await form.getByLabel("Confirm password").fill("different");
  await form.getByRole("button", { name: "Create account" }).click();
  await expect(form.getByText("Enter a valid email address.")).toBeVisible();
  await expect(form.getByText("Use at least 8 characters.")).toBeVisible();
  await expect(form.getByText("Passwords do not match.")).toBeVisible();
  await expect(page).toHaveURL(/\/register/);
});

test("register → profile created → onboarding (new user has no organization)", async () => {
  const form = page.getByRole("form", { name: "Create account" });
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password", { exact: true }).fill(user.password);
  await form.getByLabel("Confirm password").fill(user.password);
  await form.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/onboarding$/, { timeout: 120_000 });
  await expect(
    page.getByRole("heading", { level: 1, name: "Set up your workspace" }),
  ).toBeVisible();

  const profile = await findProfile(user.email);
  expect(profile, "users/{uid} profile document").not.toBeNull();
  expect(profile!.displayName?.stringValue).toBe(user.name);
  expect(profile!.createdAt?.timestampValue).toBeTruthy();
  expect(Object.keys(profile!).sort()).toEqual([
    "createdAt",
    "displayName",
    "email",
    "photoURL",
    "uid",
    "updatedAt",
  ]);
});

test("signed-in users without an organization are routed to onboarding, never back to /login", async () => {
  await visit("/login");
  await expect(page).toHaveURL(/\/onboarding$/);
  await visit("/dashboard");
  await expect(page).toHaveURL(/\/onboarding$/);
});

test("completing onboarding lands on the dashboard", async () => {
  await visit("/onboarding");
  const form = page.getByRole("form", { name: "Create organization" });
  await form.getByLabel("Organization name").fill(`Auth Org ${run}`);
  await form.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 120_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
  // No fake statistics for a new organization: an empty state with next steps.
  await expect(page.getByText("No data to summarize yet")).toBeVisible();
});

test("members skip onboarding and auth pages; refresh and deep links keep the session", async () => {
  await visit("/onboarding");
  await expect(page).toHaveURL(/\/dashboard$/);
  await visit("/login");
  await expect(page).toHaveURL(/\/dashboard$/);
  await visit("/register");
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
  await visit("/findings");
  await expect(page.getByRole("heading", { level: 1, name: "Findings" })).toBeVisible();
  await visit("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  // Role is loaded from the server-side membership (creator = admin).
  await expect(page.getByText("Your role")).toBeVisible();
  await expect(page.getByText("Admin", { exact: true }).first()).toBeVisible();
});

test("logout → /login; Back and direct navigation cannot reach the dashboard", async () => {
  await visit("/dashboard");
  await signOutViaMenu();
  await page.goBack();
  await page.waitForLoadState("networkidle");
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toHaveCount(0);
  await visit("/dashboard");
  await expect(page).toHaveURL(/\/login\?next=%2Fdashboard$/);
});

test("invalid credentials show a friendly error and stay on /login", async () => {
  await visit("/login");
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password").fill("not-the-password");
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(form.getByRole("alert")).toHaveText("The email or password is incorrect.");
  await expect(page).toHaveURL(/\/login$/);
});

test("login → dashboard; a deep link returns to the requested page", async () => {
  await visit("/findings?status=all");
  await expect(page).toHaveURL(/\/login\?next=/);
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password").fill(user.password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/findings\?status=all$/, { timeout: 120_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Findings" })).toBeVisible();

  await signOutViaMenu();
  // The submit button is enabled only once React has hydrated; typing earlier would be reset.
  await expect(page.getByRole("form", { name: "Sign in" }).getByRole("button", { name: "Sign in" })).toBeEnabled();
  await page.getByRole("form", { name: "Sign in" }).getByLabel("Work email").fill(user.email);
  await page.getByRole("form", { name: "Sign in" }).getByLabel("Password").fill(user.password);
  await page
    .getByRole("form", { name: "Sign in" })
    .getByRole("button", { name: "Sign in" })
    .click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 120_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
});

test("registering an existing email shows a duplicate-account error", async () => {
  await signOutViaMenu();
  await visit("/register");
  const form = page.getByRole("form", { name: "Create account" });
  await form.getByLabel("Full name").fill("Someone Else");
  await form.getByLabel("Work email").fill(user.email);
  await form.getByLabel("Password", { exact: true }).fill(user.password);
  await form.getByLabel("Confirm password").fill(user.password);
  await form.getByRole("button", { name: "Create account" }).click();
  await expect(form.getByRole("alert")).toContainText("An account with this email already exists");
  await expect(page).toHaveURL(/\/register/);
});

test("password reset confirms without revealing whether the account exists", async () => {
  for (const email of [user.email, `nobody-${run}@example.com`]) {
    await visit("/forgot-password");
    await page.getByLabel("Work email").fill(email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText("Check your inbox")).toBeVisible();
    await expect(page.getByText(`If an account exists for ${email}`)).toBeVisible();
  }
});

test("Google sign-in (emulator account picker) → onboarding for a new Google user", async () => {
  await visit("/login");
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  await popup.getByText("Add new account").click();
  await popup.getByText("Auto-generate user information").click();
  await popup.getByText("Sign in with Google.com").click();
  // New Google user: authenticated, profile created, no organization yet.
  await expect(page).toHaveURL(/\/onboarding$/, { timeout: 120_000 });
  await expect(
    page.getByRole("heading", { level: 1, name: "Set up your workspace" }),
  ).toBeVisible();
});

test("existing Google user: same account, profile and membership → dashboard", async () => {
  // Finish onboarding for the Google user created above.
  const form = page.getByRole("form", { name: "Create organization" });
  await form.getByLabel("Organization name").fill(`Google Org ${run}`);
  await form.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 120_000 });
  await page.getByRole("button", { name: "Account menu" }).click();
  const email = (await page
    .getByRole("menu")
    .locator("span.text-xs")
    .first()
    .textContent())!.trim();
  await page.keyboard.press("Escape");
  await signOutViaMenu();

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  await popup.getByText(email).click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 120_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();

  const host = process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
  const res = await fetch(
    `http://${host}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users?pageSize=500`,
    {
      headers: { Authorization: "Bearer owner" },
    },
  );
  const docs =
    ((await res.json()) as { documents?: { fields: { email?: { stringValue?: string } } }[] })
      .documents ?? [];
  expect(docs.filter((d) => d.fields.email?.stringValue === email.toLowerCase())).toHaveLength(1);
});
