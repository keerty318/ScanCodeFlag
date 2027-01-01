import { expect, test } from "@playwright/test";

const PROTECTED_ROUTES = [
  "/dashboard",
  "/repositories",
  "/repositories/github-acme-web-12345678",
  "/scans",
  "/scans/scan-abc123",
  "/flags",
  "/flags/flag-abc123",
  "/findings",
  "/findings/finding-abc123",
  "/findings?risk=high&sort=score",
  "/imports",
  "/pull-requests",
  "/evaluation",
  "/audit-log",
  "/settings",
  "/settings/team",
  "/onboarding",
] as const;

test("home page renders the product shell", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/Feature Flag Manager/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
});

test.describe("protected routes", () => {
  for (const path of PROTECTED_ROUTES) {
    test(`${path} redirects anonymous users to sign in`, async ({ page }) => {
      await page.goto(path);
      await expect(page).toHaveURL(
        (url) => url.pathname === "/login" && url.searchParams.get("next") === path,
      );
      await expect(page.getByRole("form", { name: "Sign in" })).toBeVisible();
    });
  }

  test("keeps invite links through the sign-in redirect", async ({ page }) => {
    await page.goto("/onboarding?invite=org1.token");
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/login" &&
        url.searchParams.get("next") === "/onboarding?invite=org1.token",
    );
  });

  test("GitHub install and callback routes require a signed-in user", async ({ page }) => {
    await page.goto("/api/integrations/github/install");
    await expect(page).toHaveURL(
      (url) => url.pathname === "/login" && url.searchParams.get("next") === "/repositories",
    );
    await page.goto("/api/integrations/github/callback?installation_id=1&state=x&code=y");
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/login" &&
        (url.searchParams.get("next") ?? "").startsWith("/api/integrations/github/callback"),
    );
  });

  test("rejects a forged session cookie on the server", async ({ page, context, baseURL }) => {
    await context.addCookies([
      { name: "__session", value: "forged.session.cookie", url: baseURL! },
    ]);
    await page.goto("/dashboard");
    // The proxy lets it through (cookie present); the layout verifies it and redirects.
    await expect(page).toHaveURL((url) => url.pathname === "/login");
  });
});

test.describe("authentication pages", () => {
  test("login validates input before contacting Firebase", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /continue with google/i })).toBeVisible();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Enter a valid email address.")).toBeVisible();
    await expect(page.getByText("Enter your password.")).toBeVisible();
  });

  test("register validates all fields", async ({ page }) => {
    await page.goto("/register");
    await page.getByLabel("Password", { exact: true }).fill("short");
    await page.getByLabel("Confirm password").fill("other");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText("Enter your name.")).toBeVisible();
    await expect(page.getByText("Use at least 8 characters.")).toBeVisible();
    await expect(page.getByText("Passwords do not match.")).toBeVisible();
  });

  test("login and register link to each other and to password reset", async ({ page }) => {
    await page.goto("/login");
    await page.getByRole("link", { name: "Forgot password?" }).click();
    await expect(page.getByRole("form", { name: "Reset password" })).toBeVisible();
    await page.getByRole("link", { name: "Back to sign in" }).click();
    await page.getByRole("link", { name: "Create one" }).click();
    await expect(page.getByRole("form", { name: "Create account" })).toBeVisible();
  });

  test("ignores unsafe next parameters", async ({ page }) => {
    await page.goto("/register?next=https://evil.example");
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/login?next=%2Fonboarding",
    );
  });
});

test.describe("mobile", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("sign-in page fits the viewport", async ({ page }) => {
    await page.goto("/login");
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  });
});

test("serves the usage CSV template as a download", async ({ request }) => {
  const response = await request.get("/api/imports/template");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("text/csv");
  expect(response.headers()["content-disposition"]).toContain("usage-import-template.csv");
  const [header] = (await response.text()).split(/\r?\n/);
  expect(header).toBe(
    "organizationId,repositoryId,flagKey,timestamp,environment,userOrActorId,enabled,evaluationCount,source,metadata",
  );
});

test("unknown routes show the not-found page", async ({ page }) => {
  const response = await page.goto("/does-not-exist");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: /page not found/i })).toBeVisible();
});

test("serves security headers on pages and API routes", async ({ request }) => {
  for (const path of ["/", "/login", "/api/imports/template"]) {
    const res = await request.get(path);
    const h = res.headers();
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["x-content-type-options"], path).toBe("nosniff");
    expect(h["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(h["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    expect(h["x-powered-by"], path).toBeUndefined();
  }
});

test("rejects cross-origin session requests", async ({ request }) => {
  const res = await request.post("/api/auth/session", {
    headers: { origin: "https://evil.example" },
    data: { idToken: "x" },
  });
  expect(res.status()).toBe(403);
  expect(await res.text()).not.toMatch(/at \w+ \(|\.ts:\d+/);
});
