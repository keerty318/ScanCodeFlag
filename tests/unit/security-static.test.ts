// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SECURITY_HEADERS } from "../../next.config";

/**
 * Static security audit of the code base: guards the invariants that keep
 * secrets server-side and make every entry point authenticate, authorize,
 * validate, rate limit and report errors safely.
 */

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? files(path)
      : /\.(ts|tsx)$/.test(name)
        ? [path.replace(/\\/g, "/")]
        : [];
  });
}
const read = (f: string) => readFileSync(f, "utf8");
const SOURCE = ["app", "components", "hooks", "lib", "services", "domain"].flatMap(files);
const isClient = (src: string) => /^["']use client["']/.test(src);
const isServerAction = (src: string) => /^["']use server["']/.test(src);

describe("Server Actions", () => {
  const actionFiles = SOURCE.filter((f) => isServerAction(read(f)));

  it("exist and are all known", () => {
    expect(actionFiles.length).toBeGreaterThanOrEqual(9);
  });

  it("every exported action runs through authenticatedAction (auth, rate limit, safe errors)", () => {
    for (const file of actionFiles) {
      const src = read(file);
      const exported = [...src.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]!);
      expect(exported.length, file).toBeGreaterThan(0);
      for (const name of exported) {
        const start = src.indexOf(`export async function ${name}(`);
        const next = src.indexOf("\nexport ", start + 1);
        const body = src.slice(start, next === -1 ? undefined : next);
        expect(body.includes("authenticatedAction("), `${file}: ${name}`).toBe(true);
      }
      expect(src, file).not.toMatch(/getAdminDb|getAdminAuth|firebase-admin/); // data access goes through services
    }
  });

  it("costly actions use the expensive rate limit", () => {
    const expensive = [
      "startScanAction",
      "generatePatchAction",
      "createPullRequestAction",
      "importUsageFileAction",
      "inviteMemberAction",
      "createOrganizationAction",
      "listGitHubUserRepositoriesAction",
      "importGitHubRepositoriesAction",
      "proposeCleanupAction",
      "acceptCleanupAction",
      "explainCodeFindingAction",
    ];
    const all = actionFiles.map(read).join("\n");
    for (const name of expensive) {
      const start = all.indexOf(`export async function ${name}(`);
      expect(start, name).toBeGreaterThan(-1);
      const next = all.indexOf("\nexport ", start + 1);
      expect(all.slice(start, next === -1 ? undefined : next), name).toContain(
        'rateLimit: "expensive"',
      );
    }
  });

  it("the wrapper verifies the session, rate limits and records the request context", () => {
    const wrapper = read("lib/server/action.ts");
    expect(wrapper).toMatch(/^import "server-only";/);
    expect(wrapper).toContain("getCurrentUser()");
    expect(wrapper).toContain("getRateLimiter()");
    expect(wrapper).toContain("requestContextFromHeaders(await headers())");
  });
});

describe("API routes", () => {
  const routes = files("app/api").filter((f) => f.endsWith("/route.ts"));
  const GUARDS: Record<string, RegExp[]> = {
    "app/api/auth/session/route.ts": [
      /isSameOrigin/,
      /RATE_LIMITS\.login/,
      /verifyAppCheckToken/,
      /recordAuthEvent\(\s*"auth\.login"/,
      /recordAuthEvent\(\s*"auth\.logout"/,
      /ensureUserProfile\(/,
      /status: 503|error\(503/,
      /createSessionRequestSchema\.safeParse/,
    ],
    "app/api/imports/template/route.ts": [/static content; contains no organization data/i],
    "app/api/integrations/github/install/route.ts": [
      /getWorkspace\(\)/,
      /hasPermission\(.*"integrations\.manage"\)/,
      /issueInstallState\(github\.config\.stateSecret, \{/,
      /response\.cookies\.set\(GITHUB_STATE_COOKIE, nonce, stateCookieOptions\(/,
    ],
    "app/api/integrations/github/callback/route.ts": [
      // The uid comes from the server-side session only.
      /const user = await getCurrentUser\(\);/,
      /verifyInstallState/,
      // One-time state: the nonce must match this browser's httpOnly state cookie, which every later response deletes.
      /if \(!state \|\| !stateMatchesCookie\(state, request\.cookies\.get\(GITHUB_STATE_COOKIE\)\?\.value\)\) return fail\("invalid_state"\)/,
      /response\.cookies\.set\(GITHUB_STATE_COOKIE, "", \{ \.\.\.stateCookieOptions\(secure\), maxAge: 0 \}\)/,
      /state\.uid !== user\.uid/,
      // Proves the GitHub user can access the installation in the URL, and returns who they are.
      /verifyInstallationAccess/,
      /if \(!verified\) return fail\("not_authorized"\)/,
      // The user token goes only to the encrypted session cookie; the integration gets the identity.
      /const \{ accessToken, \.\.\.githubUser \} = verified;/,
      /completeGitHubInstallation\(actor, organizationId, installationId, githubUser\)/,
      // Authorize flow: the organization's installation comes from Firestore, never from the URL, and must be accessible to the user.
      /getIntegration\(organizationId\)/,
      /if \(!result\.token\) return fail\("installation_not_accessible"\)/,
      // Several reachable installations: GitHub's list is sealed for this user; nothing is linked until they choose.
      /sealInstallationChoice\(github\.config\.stateSecret, \{/,
      // The identity GitHub reported is linked to this Firebase user.
      /await service\.recordGitHubConnection\(actor, organizationId, identity, installationId\)/,
      /await service\.completeGitHubInstallation\(actor, organizationId, active\[0\]!\.id, identity\)/,
      /sealGitHubSession\(/,
    ],
    "app/api/integrations/github/authorize/route.ts": [
      // Signed-in member of the active organization who may import.
      /getWorkspace\(\)/,
      // Members who may import (maintainer+) connect their own account; installing the App needs an admin.
      /if \(!hasPermission\(role, "repositories\.import"\)\) return back\("forbidden"\)/,
      /if \(!linked && !hasPermission\(role, "integrations\.manage"\)\) return back\("not_connected"\)/,
      /issueInstallState\(github\.config\.stateSecret, \{ organizationId, uid: workspace\.user\.uid, purpose: "authorize" \}\)/,
      /response\.cookies\.set\(GITHUB_STATE_COOKIE, nonce, stateCookieOptions\(/,
    ],
    "app/api/integrations/github/webhook/route.ts": [
      // HMAC over the raw body, refused when no secret is configured; size-capped; payload is only a trigger.
      /const secret = webhookSecret\(\);/,
      /if \(!secret\) return NextResponse\.json\(\{ error: "webhooks not configured" \}, \{ status: 503 \}\)/,
      /isValidWebhookSignature\(secret, raw, request\.headers\.get\("x-hub-signature-256"\)\)/,
      /MAX_WEBHOOK_BYTES/,
    ],
    "app/api/scans/[scanId]/report/route.ts": [
      // Signed-in member of the active organization; the service re-checks the role and scopes the scan to that organization.
      /getWorkspace\(\)/,
      /workspace\.status === "unauthenticated"/,
      /reports\.scanCsv\(toActor\(workspace\.user\), workspace\.active\.organization\.id, scanId\)/,
      /"Cache-Control": "private, no-store"/,
    ],
    "app/api/internal/scans/worker/route.ts": [
      /isValidWorkerSecret/,
      /scanJobSchema\.safeParse/,
      /MAX_BODY_BYTES/,
      /status: 500/,
    ],
  };

  it("every route has a reviewed guard", () => {
    expect(routes.sort()).toEqual(Object.keys(GUARDS).sort());
    for (const [file, guards] of Object.entries(GUARDS)) {
      const src = read(file);
      for (const guard of guards) expect(src, `${file} ${guard}`).toMatch(guard);
    }
  });

  it("never return error stacks or raw exceptions", () => {
    for (const file of routes) {
      const src = read(file);
      expect(src, file).not.toMatch(/\.stack\b/);
      expect(src, file).not.toMatch(/json\(\s*\{[^}]*error:\s*(error|e)\b/);
      expect(src, file).not.toMatch(/String\(error\)/);
    }
  });
});

describe("secrets stay server-side", () => {
  const SERVER_ONLY_MODULES = [
    "lib/env/server.ts",
    "lib/server/action.ts",
    "lib/server/services.ts",
    "lib/server/rate-limiter.ts",
    "lib/auth/auth-audit.ts",
    "lib/firebase/server/admin.ts",
    "lib/firebase/server/session.ts",
    "lib/firebase/server/app-check.ts",
    "lib/firebase/server/audit.ts",
    "lib/firebase/server/org-store.ts",
    "lib/ai/index.ts",
    "lib/ai/openai-compatible-provider.ts",
    "lib/scans/index.ts",
    "lib/highlight.ts",
    "lib/integrations/git-gateway.ts",
    "lib/dashboard/queries.ts",
  ];

  it("server modules import server-only", () => {
    for (const file of SERVER_ONLY_MODULES)
      expect(read(file), file).toMatch(/^import "server-only";/);
    for (const file of files("lib/integrations/github")) {
      const src = read(file);
      if (/process\.env|privateKey|clientSecret/.test(src) && !file.endsWith("callback-errors.ts"))
        expect(src, file).toMatch(/import "server-only";/);
    }
  });

  it("client components never import server modules or read server env", () => {
    const forbidden =
      /@\/lib\/(env\/server|server\/|firebase\/server|ai|scans"|highlight|integrations\/(github|git-gateway|registry))|@\/domain\/services|firebase-admin|node:crypto|process\.env\.(?!NEXT_PUBLIC_|NODE_ENV)/;
    const offenders = SOURCE.filter((f) => isClient(read(f)) && forbidden.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it("only public configuration is exposed to the browser", () => {
    const client = read("lib/env/client.ts");
    const publicVars = [...client.matchAll(/(NEXT_PUBLIC_[A-Z0-9_]+)/g)].map((m) => m[1]!);
    const allowed =
      /^NEXT_PUBLIC_(FIREBASE_[A-Z_]+|RECAPTCHA_ENTERPRISE_SITE_KEY|USE_FIREBASE_EMULATORS|APP_NAME|APP_URL)$/;
    for (const v of new Set(publicVars)) expect(v, v).toMatch(allowed);
    const server = read("lib/env/server.ts");
    for (const secret of [
      "AI_PROVIDER_API_KEY",
      "GITHUB_APP_PRIVATE_KEY",
      "GITHUB_APP_CLIENT_SECRET",
      "GITHUB_STATE_SECRET",
      "SCAN_WORKER_SECRET",
      "FIREBASE_SERVICE_ACCOUNT",
    ]) {
      expect(server).toContain(secret);
      expect(
        SOURCE.some((f) => isClient(read(f)) && read(f).includes(secret)),
        secret,
      ).toBe(false);
    }
  });

  it("no secrets are committed in source or examples", () => {
    const candidates = [...SOURCE, ".env.example", "firebase.json", ".firebaserc"].filter(
      existsSync,
    );
    const patterns = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bghs_[A-Za-z0-9]{20,}/,
      /\bgithub_pat_[A-Za-z0-9_]{20,}/,
      /\bsk-[A-Za-z0-9]{32,}/,
      /"private_key":\s*"/,
    ];
    for (const file of candidates) {
      const src = read(file);
      for (const p of patterns) expect(p.test(src), `${file} ${p}`).toBe(false);
    }
  });
});

describe("rendering and error disclosure", () => {
  it("raw HTML is only injected from the server-side highlighter (escaped by Shiki)", () => {
    const users = SOURCE.filter((f) => read(f).includes("dangerouslySetInnerHTML"));
    expect(users).toEqual(["components/findings/code-references.tsx"]);
  });

  it("error boundaries never render error messages or stacks", () => {
    for (const file of ["app/error.tsx", "app/global-error.tsx", "app/(app)/error.tsx"].filter(
      existsSync,
    )) {
      const src = read(file);
      expect(src, file).not.toMatch(/\{\s*error\.(message|stack)\s*\}/);
      expect(src, file).not.toMatch(/error\.stack/);
    }
  });

  it("external links open safely", () => {
    for (const file of SOURCE) {
      const src = read(file);
      for (const m of src.matchAll(/target="_blank"[^>]*>/g))
        expect(m[0], file).toMatch(/rel="noopener noreferrer"/);
    }
  });
});

describe("HTTP security headers", () => {
  const header = (key: string) => SECURITY_HEADERS.find((h) => h.key === key)?.value;
  it("deny framing, sniffing and unneeded browser features", () => {
    expect(header("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(header("Content-Security-Policy")).toContain("object-src 'none'");
    expect(header("X-Frame-Options")).toBe("DENY");
    expect(header("X-Content-Type-Options")).toBe("nosniff");
    expect(header("Strict-Transport-Security")).toMatch(/max-age=\d{8,}/);
    expect(header("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(header("Permissions-Policy")).toContain("camera=()");
  });
});

describe("security rules files", () => {
  it("Firestore denies by default and lets clients write nothing under organizations except reads", () => {
    const rules = read("firebase/firestore.rules");
    expect(rules).toMatch(/match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
    const orgBlock = rules.slice(
      rules.indexOf("match /organizations/{orgId} {"),
      rules.indexOf("// Lets a user list their own memberships"),
    );
    expect(orgBlock).not.toMatch(/allow (create|update|delete|write): if (?!false)/);
  });

  it("Storage denies by default and accepts no client uploads of usage logs or patches", () => {
    const rules = read("firebase/storage.rules");
    expect(rules).toMatch(/match \/\{allPaths=\*\*\} \{\s*allow read, write: if false;/);
    for (const area of ["imports", "patches"]) {
      const block = rules.slice(rules.indexOf(`match /organizations/{orgId}/${area}/{fileName}`));
      expect(block).toMatch(/^match [^\n]+\{\s*allow read, write: if false;\s*\}/);
    }
  });

  it("no application code uses the Firebase Storage SDK in the browser", () => {
    for (const file of ["components/imports/upload-card.tsx", "lib/firebase/client/app.ts"]) {
      expect(read(file)).not.toMatch(/firebase\/storage/);
    }
  });
});
