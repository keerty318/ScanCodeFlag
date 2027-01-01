// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REDACTED, buildAuditDocument, redactAuditMetadata } from "@/domain/audit/audit-document";
import { orgCollectionPath } from "@/domain/data/collections";
import { AUDIT_ACTIONS, auditLogSchema } from "@/domain/models/audit-log";
import { ServiceError } from "@/domain/organizations/errors";
import { MemoryLogger } from "@/domain/scans/logger";
import {
  FirestoreRateLimiter,
  MemoryRateLimiter,
  RATE_LIMITS,
  consumeSafely,
  rateLimitDocId,
  type RateLimiter,
} from "@/domain/security/rate-limit";
import {
  clientIpFromHeaders,
  currentRequestContext,
  requestContextFromHeaders,
  runWithRequestContext,
  sanitizeIp,
  sanitizeUserAgent,
} from "@/domain/security/request-context";
import { usageRowSchema } from "@/domain/usage/usage-row";
import { assertSafeSegment } from "@/lib/firebase/shared/paths";
import { runAction } from "@/lib/server/action-core";
import { MemoryDataStore } from "../support/memory-data-store";

const NOW = new Date("2026-10-05T12:00:00Z");
const actor = { uid: "u1", email: "u1@acme.dev", displayName: "U1" };
const context = { ipAddress: "203.0.113.7", userAgent: "Mozilla/5.0 Test", requestId: "req-1" };
const headers = (h: Record<string, string>) => ({
  get: (name: string) => h[name.toLowerCase()] ?? null,
});

// ================================================================ Server Action wrapper

describe("runAction (every Server Action)", () => {
  const deps = (overrides: Partial<Parameters<typeof runAction>[0]> = {}) => ({
    actor,
    context,
    limiter: new MemoryRateLimiter(() => NOW),
    logger: new MemoryLogger(),
    ...overrides,
  });

  it("rejects unauthenticated calls without running the body", async () => {
    const body = vi.fn();
    expect(await runAction(deps({ actor: null }), body)).toEqual({
      ok: false,
      error: { code: "unauthenticated", message: "Your session has expired. Sign in again." },
    });
    expect(body).not.toHaveBeenCalled();
  });

  it("returns service errors' safe messages", async () => {
    const result = await runAction(deps(), async () => {
      throw new ServiceError("permission-denied", "Only admins can do that.");
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "permission-denied", message: "Only admins can do that." },
    });
  });

  it("never returns stack traces, provider responses or secrets for unexpected errors", async () => {
    const logger = new MemoryLogger();
    const result = await runAction(deps({ logger }), async () => {
      throw new Error("connect ECONNREFUSED; token=ghs_supersecret at /srv/app/lib/github.ts:42");
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("internal");
    expect(result.error.message).toMatch(
      /^Something went wrong\. Please try again\. \(Reference [0-9a-f]{12}\)$/,
    );
    expect(JSON.stringify(result)).not.toMatch(/ghs_|ECONNREFUSED|\.ts:|stack/);
    const reference = result.error.message.match(/Reference ([0-9a-f]+)/)![1];
    expect(logger.entries.find((e) => e.reference === reference)).toMatchObject({
      severity: "ERROR",
      uid: "u1",
    });
  });

  it("reports a missing Firestore index as a setup problem, not 'try again', without the index URL", async () => {
    const logger = new MemoryLogger();
    const result = await runAction(deps({ logger }), async () => {
      throw Object.assign(new Error("9 FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/p/firestore/indexes?create_composite=abc"), { code: 9 });
    });
    expect(result).toEqual({ ok: false, error: { code: "unavailable", message: expect.stringMatching(/^The database isn't fully set up: a Firestore index .* \(npm run deploy:indexes\).* \(Reference [0-9a-f]{12}\)$/) } });
    expect(JSON.stringify(result)).not.toMatch(/console\.firebase|create_composite/);
    expect(logger.entries).toContainEqual(expect.objectContaining({ severity: "ERROR", message: "Firestore index missing", uid: "u1" }));

    // Other FAILED_PRECONDITION errors (e.g. a transaction conflict) keep the generic path.
    const other = await runAction(deps(), async () => {
      throw Object.assign(new Error("9 FAILED_PRECONDITION: the stored version does not match"), { code: 9 });
    });
    expect(!other.ok && other.error.code).toBe("internal");
  });

  it("reports a missing bucket for the optional report cache as setup", async () => {
    const logger = new MemoryLogger();
    const result = await runAction(deps({ logger }), async () => {
      throw Object.assign(new Error("The specified bucket does not exist."), { code: 404 });
    });
    expect(result).toEqual({ ok: false, error: { code: "unavailable", message: expect.stringMatching(/^The optional report cache is turned on \(REPORT_STORAGE=firebase\).*REPORT_STORAGE=none.* \(Reference [0-9a-f]{12}\)$/) } });
    expect(logger.entries).toContainEqual(expect.objectContaining({ message: "Cloud Storage bucket missing" }));
  });

  it("rate limits per user and policy", async () => {
    const limiter = new MemoryRateLimiter(() => NOW);
    const d = deps({ limiter });
    for (let i = 0; i < RATE_LIMITS.expensive.limit; i++) {
      expect((await runAction(d, async () => "ok", { rateLimit: "expensive" })).ok).toBe(true);
    }
    const blocked = await runAction(d, async () => "ok", { rateLimit: "expensive" });
    expect(blocked).toMatchObject({ ok: false, error: { code: "rate-limited" } });
    // A different user and a different policy are unaffected.
    expect(
      (
        await runAction({ ...d, actor: { ...actor, uid: "u2" } }, async () => "ok", {
          rateLimit: "expensive",
        })
      ).ok,
    ).toBe(true);
    expect((await runAction(d, async () => "ok")).ok).toBe(true);
  });

  it("fails open (and logs) if the limiter itself is unavailable", async () => {
    const logger = new MemoryLogger();
    const broken: RateLimiter = {
      consume: async () => Promise.reject(new Error("firestore down")),
    };
    expect(await runAction(deps({ limiter: broken, logger }), async () => 1)).toEqual({
      ok: true,
      data: 1,
    });
    expect(logger.entries[0]).toMatchObject({
      severity: "ERROR",
      message: "Rate limiter unavailable; allowing request",
    });
  });

  it("runs the body inside the request context, so audit entries get IP and user agent", async () => {
    const result = await runAction(deps(), async () =>
      buildAuditDocument({ organizationId: "orgA", action: "settings.updated", actorUid: "u1" }),
    );
    expect(result).toMatchObject({
      ok: true,
      data: { ipAddress: "203.0.113.7", userAgent: "Mozilla/5.0 Test" },
    });
    expect(currentRequestContext()).toBeNull();
  });
});

// ================================================================ audit documents

describe("audit documents", () => {
  it("use the required field names and carry request metadata", () => {
    const doc = runWithRequestContext(context, () =>
      buildAuditDocument({
        organizationId: "orgA",
        action: "patch.generated",
        actorUid: "u1",
        actorEmail: "u1@acme.dev",
        target: { type: "patch", id: "p1" },
        metadata: { findingId: "f1" },
      }),
    );
    expect(doc).toEqual({
      organizationId: "orgA",
      actorUserId: "u1",
      actorEmail: "u1@acme.dev",
      action: "patch.generated",
      resourceType: "patch",
      resourceId: "p1",
      metadata: { findingId: "f1" },
      ipAddress: "203.0.113.7",
      userAgent: "Mozilla/5.0 Test",
    });
    expect(auditLogSchema.safeParse({ ...doc, timestamp: NOW }).success).toBe(true);
    expect(Object.keys(auditLogSchema.shape).sort()).toEqual(
      [
        "action",
        "actorEmail",
        "actorUserId",
        "ipAddress",
        "metadata",
        "organizationId",
        "resourceId",
        "resourceType",
        "timestamp",
        "userAgent",
      ].sort(),
    );
  });

  it("record background work without request metadata", () => {
    expect(
      buildAuditDocument({
        organizationId: "orgA",
        action: "scan.completed",
        actorUid: "system:scan-worker",
      }),
    ).toMatchObject({ ipAddress: null, userAgent: null, resourceType: null });
  });

  it("redact secret-looking metadata keys and values but keep ordinary keys", () => {
    expect(
      redactAuditMetadata({
        accessToken: "abc",
        client_secret: "x",
        password: "hunter2",
        privateKey: "k",
        apiKey: "k",
        authorization: "Basic x",
        note: "Bearer eyJhbGci",
        gh: "ghs_123",
        flagKey: "new_checkout",
        idempotencyKeyLength: 32,
        artifactSha256: "ab".repeat(32),
      }),
    ).toEqual({
      accessToken: REDACTED,
      client_secret: REDACTED,
      password: REDACTED,
      privateKey: REDACTED,
      apiKey: REDACTED,
      authorization: REDACTED,
      note: REDACTED,
      gh: REDACTED,
      flagKey: "new_checkout",
      idempotencyKeyLength: 32,
      artifactSha256: "ab".repeat(32),
    });
    expect(String(redactAuditMetadata({ long: "x".repeat(2000) }).long)).toHaveLength(500);
  });

  it("reject unknown actions", () => {
    expect(() =>
      buildAuditDocument({ organizationId: "orgA", action: "made.up" as never, actorUid: "u1" }),
    ).toThrow();
  });

  it("cover every required audited activity, and each is emitted by server code", () => {
    const required = {
      login: "auth.login",
      logout: "auth.logout",
      "organization creation": "organization.created",
      "member invitation": "invitation.created",
      "role changes": "member.role_changed",
      "repository connection": "repository.connected",
      "usage upload": "usage_import.created",
      scan: "scan.requested",
      "finding changes": "finding.reviewed",
      "AI analysis": "ai.analysis_completed",
      "patch generation": "patch.generated",
      "PR creation": "pull_request.opened",
      "PR failure": "pull_request.failed",
      "settings changes": "settings.updated",
    } as const;
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
      });
    const source = ["domain", "lib", "app"]
      .flatMap(files)
      .filter((f) => !f.endsWith("audit-log.ts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    for (const [activity, action] of Object.entries(required)) {
      expect(AUDIT_ACTIONS, activity).toContain(action);
      expect(source.includes(`"${action}"`), `${activity} (${action}) is emitted`).toBe(true);
    }
  });
});

// ================================================================ request context

describe("request context", () => {
  it("takes the client IP from the left-most X-Forwarded-For entry and validates it", () => {
    expect(clientIpFromHeaders(headers({ "x-forwarded-for": "198.51.100.4, 10.0.0.1" }))).toBe(
      "198.51.100.4",
    );
    expect(clientIpFromHeaders(headers({ "x-forwarded-for": "2001:db8::1" }))).toBe("2001:db8::1");
    expect(clientIpFromHeaders(headers({ "x-forwarded-for": "<script>, 1.2.3.4" }))).toBeNull();
    expect(clientIpFromHeaders(headers({ "x-real-ip": "::ffff:192.0.2.9" }))).toBe("192.0.2.9");
    expect(clientIpFromHeaders(headers({}))).toBeNull();
  });

  it("sanitises IPs and user agents", () => {
    expect(sanitizeIp("999.1.1.1")).toBeNull();
    expect(sanitizeIp("[2001:db8::2]")).toBe("2001:db8::2");
    expect(sanitizeUserAgent("Agent\u0000\nInjected: header")).toBe("AgentInjected: header");
    expect(sanitizeUserAgent("x".repeat(1000))).toHaveLength(300);
    expect(
      requestContextFromHeaders(
        headers({ "user-agent": "UA", "x-cloud-trace-context": "abc123/1;o=1" }),
      ),
    ).toEqual({ ipAddress: null, userAgent: "UA", requestId: "abc123" });
  });
});

// ================================================================ rate limiters

describe("rate limiters", () => {
  const policy = { name: "test", limit: 2, windowMs: 1000 };

  for (const [name, make] of [
    ["memory", (now: () => Date) => new MemoryRateLimiter(now)],
    ["firestore", (now: () => Date) => new FirestoreRateLimiter(new MemoryDataStore(now), now)],
  ] as const) {
    it(`${name}: enforces the limit per key and resets after the window`, async () => {
      let t = NOW.getTime();
      const limiter = make(() => new Date(t));
      expect(await limiter.consume(policy, "a")).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterMs: 0,
      });
      expect(await limiter.consume(policy, "a")).toEqual({
        allowed: true,
        remaining: 0,
        retryAfterMs: 0,
      });
      expect(await limiter.consume(policy, "a")).toEqual({
        allowed: false,
        remaining: 0,
        retryAfterMs: 1000,
      });
      expect((await limiter.consume(policy, "b")).allowed).toBe(true);
      t += 1000;
      expect((await limiter.consume(policy, "a")).allowed).toBe(true);
    });
  }

  it("stores only hashed keys (no user ids or IPs in document ids)", async () => {
    const store = new MemoryDataStore(() => NOW);
    await new FirestoreRateLimiter(store, () => NOW).consume(RATE_LIMITS.login, "203.0.113.7");
    const paths = [...store.docs.keys()];
    expect(paths).toEqual([`rateLimits/${rateLimitDocId(RATE_LIMITS.login, "203.0.113.7")}`]);
    expect(paths[0]).not.toContain("203.0.113.7");
    expect(store.docs.get(paths[0]!)).toMatchObject({
      policy: "login",
      count: 1,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });
  });

  it("consumeSafely fails open on limiter errors", async () => {
    const onError = vi.fn();
    expect(
      await consumeSafely({ consume: () => Promise.reject(new Error("x")) }, policy, "k", onError),
    ).toMatchObject({ allowed: true });
    expect(onError).toHaveBeenCalled();
  });
});

// ================================================================ path traversal & input

describe("path traversal and malicious input", () => {
  it("rejects unsafe path segments everywhere ids become paths", () => {
    for (const bad of [
      "../x",
      "a/b",
      "",
      ".",
      "..",
      "a\\b",
      "x%2F..",
      "id\u0000",
      " spaced",
      "a".repeat(129),
    ]) {
      expect(() => assertSafeSegment(bad), JSON.stringify(bad)).toThrow();
      expect(() => orgCollectionPath(bad, "findings"), JSON.stringify(bad)).toThrow();
    }
    expect(assertSafeSegment("org_A-1")).toBe("org_A-1");
  });

  it("rejects prototype-polluting usage metadata keys", () => {
    const schema = usageRowSchema({ organizationId: "orgA", now: NOW });
    const row = (metadata: unknown) => ({
      organizationId: "orgA",
      flagKey: "checkout.v2",
      timestamp: NOW.toISOString(),
      environment: "production",
      userOrActorId: "user-1",
      enabled: true,
      evaluationCount: 1,
      source: "sdk",
      metadata,
    });
    expect(schema.safeParse(row({ region: "eu" })).success).toBe(true);
    expect(schema.safeParse(row(JSON.parse('{"__proto__": {"isAdmin": true}}'))).success).toBe(
      false,
    );
    expect(schema.safeParse(row({ constructor: "x" })).success).toBe(false);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
  });
});
