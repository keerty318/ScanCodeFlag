// @vitest-environment node
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The webhook route authenticates by HMAC signature only, and hands verified payloads to the service. */

const SECRET = "whsec_" + "x".repeat(30);
const mocks = vi.hoisted(() => ({
  env: { GITHUB_WEBHOOK_SECRET: undefined as string | undefined },
  handle: vi.fn(),
}));
vi.mock("@/lib/env/server", () => ({ getServerEnv: () => mocks.env }));
vi.mock("@/lib/integrations/github/config", () => ({
  webhookSecret: () => (mocks.env.GITHUB_WEBHOOK_SECRET && mocks.env.GITHUB_WEBHOOK_SECRET.length >= 20 ? mocks.env.GITHUB_WEBHOOK_SECRET : null),
}));
vi.mock("@/lib/server/services", () => ({ getWebhookService: () => ({ handle: mocks.handle }) }));

const { POST } = await import("@/app/api/integrations/github/webhook/route");
const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const request = (body: string, headers: Record<string, string>) =>
  new NextRequest("https://flags.example.com/api/integrations/github/webhook", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
const body = JSON.stringify({ action: "closed", installation: { id: 42 } });
const headers = (b = body) => ({
  "x-hub-signature-256": sign(b),
  "x-github-event": "pull_request",
  "x-github-delivery": "11111111-2222-3333-4444-555555555555",
});

beforeEach(() => {
  mocks.env.GITHUB_WEBHOOK_SECRET = SECRET;
  mocks.handle.mockReset().mockResolvedValue({ result: "processed", synced: 1 });
});

describe("POST /api/integrations/github/webhook", () => {
  it("passes signed deliveries to the service", async () => {
    const res = await POST(request(body, headers()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "processed", synced: 1 });
    expect(mocks.handle).toHaveBeenCalledWith(
      "11111111-2222-3333-4444-555555555555",
      "pull_request",
      JSON.parse(body),
    );
  });

  it("rejects missing, wrong-secret and tampered signatures without processing", async () => {
    const { "x-hub-signature-256": _sig, ...unsigned } = headers();
    void _sig;
    expect((await POST(request(body, unsigned))).status).toBe(401);
    expect(
      (
        await POST(
          request(body, {
            ...headers(),
            "x-hub-signature-256": sign(body, "another-secret-of-enough-length"),
          }),
        )
      ).status,
    ).toBe(401);
    expect((await POST(request(body.replace("42", "43"), headers()))).status).toBe(401);
    expect(
      (await POST(request(body, { ...headers(), "x-hub-signature-256": "sha1=abc" }))).status,
    ).toBe(401);
    expect(mocks.handle).not.toHaveBeenCalled();
  });

  it("refuses all webhooks while no secret is configured", async () => {
    mocks.env.GITHUB_WEBHOOK_SECRET = undefined;
    expect((await POST(request(body, headers()))).status).toBe(503);
    expect(mocks.handle).not.toHaveBeenCalled();
  });

  it("rejects oversized and malformed payloads", async () => {
    const big = JSON.stringify({ pad: "x".repeat(1024 * 1024 + 10) });
    expect((await POST(request(big, headers(big)))).status).toBe(413);
    expect((await POST(request("not json", headers("not json")))).status).toBe(400);
    expect(mocks.handle).not.toHaveBeenCalled();
  });

  it("returns 500 (so GitHub can redeliver) when processing fails, without leaking details", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    mocks.handle.mockRejectedValueOnce(new Error("firestore down: secret-ish detail"));
    const res = await POST(request(body, headers()));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret-ish");
  });
});
