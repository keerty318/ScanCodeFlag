import { NextResponse, type NextRequest } from "next/server";
import { isServiceError } from "@/domain/organizations/errors";
import { getDomainServices } from "@/lib/server/services";
import { getWorkspace, toActor } from "@/lib/server/workspace";

/**
 * CSV report of one scan's stored results (flag findings and unused-code
 * findings). Requires a signed-in member of the active organization; the scan
 * is looked up only inside that organization.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ scanId: string }> }) {
  const { scanId } = await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(scanId)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const workspace = await getWorkspace();
  if (workspace.status === "unauthenticated") return NextResponse.json({ error: "Sign in to download reports." }, { status: 401 });
  if (workspace.status !== "ready") return NextResponse.json({ error: "Join an organization first." }, { status: 403 });
  try {
    const report = await getDomainServices().reports.scanCsv(toActor(workspace.user), workspace.active.organization.id, scanId);
    return new Response(report.csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${report.fileName}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (isServiceError(error)) {
      // ServiceError messages are written for end users (no internals).
      const status = error.code === "permission-denied" ? 403 : error.code === "not-found" ? 404 : error.code === "conflict" ? 409 : 400;
      const userMessage = error.message;
      return NextResponse.json({ error: userMessage }, { status });
    }
    console.error("Scan report failed", error instanceof Error ? error.name : "unknown");
    return NextResponse.json({ error: "The report couldn't be generated." }, { status: 500 });
  }
}
