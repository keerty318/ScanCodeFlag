import { NextResponse, type NextRequest } from "next/server";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { webhookSecret } from "@/lib/integrations/github/config";
import { isValidWebhookSignature, MAX_WEBHOOK_BYTES } from "@/lib/integrations/github/webhook";
import { getWebhookService } from "@/lib/server/services";

/**
 * GitHub App webhook endpoint. Authenticated only by the HMAC signature over
 * the raw body (X-Hub-Signature-256); refused when no secret is configured.
 * Payloads are triggers only: PR state is re-read from GitHub.
 */
export async function POST(request: NextRequest) {
  const secret = webhookSecret();
  if (!secret) return NextResponse.json({ error: "webhooks not configured" }, { status: 503 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_WEBHOOK_BYTES) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }
  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BYTES)
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  if (!isValidWebhookSignature(secret, raw, request.headers.get("x-hub-signature-256"))) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  const event = request.headers.get("x-github-event") ?? "";
  const deliveryId = request.headers.get("x-github-delivery") ?? "";
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  try {
    const outcome = await getWebhookService().handle(deliveryId, event, payload);
    return NextResponse.json(outcome);
  } catch (error) {
    // 500: GitHub shows the delivery as failed so it can be redelivered. Details stay in the logs.
    jsonConsoleLogger.log({
      severity: "ERROR",
      message: "GitHub webhook processing failed",
      event: event.slice(0, 60),
      deliveryId: deliveryId.slice(0, 64),
      error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "unknown",
    });
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
