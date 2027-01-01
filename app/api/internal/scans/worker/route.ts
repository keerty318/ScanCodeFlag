import { NextResponse, type NextRequest } from "next/server";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { scanJobSchema } from "@/domain/scans/queue";
import { getServerEnv } from "@/lib/env/server";
import { getScanRuntime } from "@/lib/scans";
import { isValidWorkerSecret } from "@/lib/scans/worker-auth";

/**
 * Cloud Tasks delivery endpoint: runs one scan step and enqueues the next.
 * Authenticated by a shared secret header (constant-time compare). Always
 * answers 2xx once the job is understood — retries are scheduled by the
 * worker itself, so Cloud Tasks must not redeliver on handled failures.
 */
const MAX_BODY_BYTES = 8 * 1024;

export async function POST(request: NextRequest) {
  if (!isValidWorkerSecret(getServerEnv().SCAN_WORKER_SECRET, request.headers.get("x-scan-worker-secret"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }
  const parsed = scanJobSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid job" }, { status: 400 });

  try {
    const result = await getScanRuntime().runner.runStep(parsed.data);
    return NextResponse.json({ outcome: result.outcome, reason: result.reason ?? null });
  } catch (error) {
    // 500 makes Cloud Tasks redeliver (the worker skips duplicates). Details stay in server logs.
    jsonConsoleLogger.log({
      severity: "ERROR",
      message: "Scan worker step crashed",
      correlationId: parsed.data.correlationId,
      scanId: parsed.data.scanId,
      error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "unknown",
    });
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
