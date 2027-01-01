// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseServerEnv } from "@/lib/env/server";
import { webhookSecret } from "@/lib/integrations/github/config";
import { isValidWebhookSignature } from "@/lib/integrations/github/webhook";

/** The real signature check and secret rules (the route test mocks these). */

const SECRET = "whsec_" + "k".repeat(30);
const BODY = JSON.stringify({ action: "closed", pull_request: { title: "Entfernt: Größe ✓" } });
const sign = (body: string, secret = SECRET, prefix = "sha256=") =>
  `${prefix}${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

describe("isValidWebhookSignature", () => {
  it("accepts GitHub's sha256 signature over the raw UTF-8 body", () => {
    expect(isValidWebhookSignature(SECRET, BODY, sign(BODY))).toBe(true);
  });

  it("rejects a missing header, another algorithm, another secret or a changed body", () => {
    expect(isValidWebhookSignature(SECRET, BODY, null)).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, "")).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, sign(BODY, SECRET, "sha1="))).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, sign(BODY, SECRET, "SHA256="))).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, sign(BODY, "whsec_" + "z".repeat(30)))).toBe(
      false,
    );
    expect(isValidWebhookSignature(SECRET, BODY + " ", sign(BODY))).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY.replace("closed", "opened"), sign(BODY))).toBe(
      false,
    );
  });

  it("rejects malformed digests without throwing (wrong length, non-hex, truncated)", () => {
    const good = sign(BODY);
    expect(isValidWebhookSignature(SECRET, BODY, good.slice(0, -2))).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, `${good}00`)).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, `sha256=${"zz".repeat(32)}`)).toBe(false);
    expect(isValidWebhookSignature(SECRET, BODY, "sha256=")).toBe(false);
  });
});

describe("webhookSecret", () => {
  it("is null (webhooks refused) when unset or shorter than 20 characters", () => {
    expect(webhookSecret(parseServerEnv({}))).toBeNull();
    expect(webhookSecret(parseServerEnv({ GITHUB_WEBHOOK_SECRET: "   " }))).toBeNull();
    expect(webhookSecret(parseServerEnv({ GITHUB_WEBHOOK_SECRET: "x".repeat(19) }))).toBeNull();
  });

  it("returns a usable secret", () => {
    expect(webhookSecret(parseServerEnv({ GITHUB_WEBHOOK_SECRET: SECRET }))).toBe(SECRET);
  });
});
