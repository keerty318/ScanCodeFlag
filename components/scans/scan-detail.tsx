"use client";

import { CircleAlertIcon, TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import Link from "next/link";
import { ScanActions } from "@/components/scans/scan-actions";
import { ProgressBar, StageStepper } from "@/components/scans/scan-progress";
import { ScanStatusBadge } from "@/components/scans/scan-status-badge";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SCAN_STAGE_LABELS } from "@/domain/models/scan";
import { useLiveScan } from "@/hooks/use-live-scans";
import { useWorkspace } from "@/hooks/use-workspace";
import { formatDuration, type ScanMessageView, type ScanView } from "@/lib/scans/view";

const dateTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
      </CardHeader>
    </Card>
  );
}

function Messages({ title, items, tone }: { title: string; items: ScanMessageView[]; tone: "warning" | "error" }) {
  const Icon = tone === "error" ? CircleAlertIcon : TriangleAlertIcon;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon className={tone === "error" ? "text-destructive size-4" : "size-4 text-amber-600"} aria-hidden />
          {title} <span className="text-muted-foreground font-normal">({items.length})</span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-muted-foreground text-sm">None.</p>
        ) : (
          <ul className="space-y-3">
            {items.map((m, i) => (
              <li key={`${m.code}-${i}`} className="text-sm">
                <div className="flex flex-wrap items-center gap-x-2">
                  <span className="font-mono text-xs">{m.code}</span>
                  <span className="text-muted-foreground text-xs">
                    {SCAN_STAGE_LABELS[m.stage]} · <span suppressHydrationWarning>{new Date(m.at).toLocaleTimeString()}</span>
                    {m.retryable !== undefined ? ` · ${m.retryable ? "retried" : "not retryable"}` : ""}
                  </span>
                </div>
                <p>{m.message}</p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Pure presentation of a scan (used by the live wrapper and tests). */
export function ScanDetailView({ scan }: { scan: ScanView }) {
  const files = scan.totalFiles !== null ? `${scan.filesScanned} / ${scan.totalFiles}` : scan.filesScanned;
  return (
    <div className="space-y-6">
      <PageHeader
        title={`${scan.repositoryFullName} · ${scan.branch}`}
        description={`Scan ${scan.id} · ${scan.trigger}${scan.retryOf ? " (retry)" : ""} · commit ${scan.commitSha ? scan.commitSha.slice(0, 7) : "not resolved"}`}
        actions={<ScanActions scan={scan} />}
      />

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <ScanStatusBadge stage={scan.currentStage} status={scan.status} />
              <span className="tabular-nums">{Math.round(scan.progress)}%</span>
            </CardTitle>
            <CardDescription>Current stage: {SCAN_STAGE_LABELS[scan.currentStage]}</CardDescription>
          </div>
          {scan.attempt > 0 && (
            <span className="text-muted-foreground text-sm">
              Retry {scan.attempt} of {scan.maxAttempts - 1} for this stage
            </span>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <ProgressBar value={scan.progress} label="Scan progress" />
          <StageStepper scan={scan} />
        </CardContent>
      </Card>

      {scan.status === "partially_completed" && (
        <Alert>
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>
            The scan finished, but {scan.degradedStages.map((s) => SCAN_STAGE_LABELS[s].toLowerCase()).join(" and ")} had problems.
            Findings are based on the data that was available.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Stat label="Files scanned" value={files} />
        <Stat label="Flags detected" value={scan.flagsDetected} />
        <Stat label="Findings" value={scan.findingsGenerated} />
      </div>

      {scan.sdkDependencies.length > 0 && (
        <p className="text-muted-foreground text-sm">
          Flag SDKs in dependencies:{" "}
          {scan.sdkDependencies.map((d) => `${d.packageName}${d.version ? ` ${d.version}` : ""} (${d.manifest})`).join(", ")}
        </p>
      )}

      <Card>
        <CardContent className="pt-6">
          <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">Started</dt>
              {/* Locale formatting differs between server and browser. */}
              <dd className="font-medium" suppressHydrationWarning>
                {dateTime(scan.startedAt)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Completed</dt>
              <dd className="font-medium" suppressHydrationWarning>
                {dateTime(scan.completedAt)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Duration</dt>
              <dd className="font-medium">{formatDuration(scan.durationMs)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Correlation ID</dt>
              <dd className="font-mono text-xs break-all">{scan.correlationId}</dd>
            </div>
            {scan.retryOf && (
              <div>
                <dt className="text-muted-foreground">Retry of</dt>
                <dd>
                  <Link href={`/scans/${scan.retryOf}`} className="font-mono text-xs underline-offset-4 hover:underline">
                    {scan.retryOf}
                  </Link>
                </dd>
              </div>
            )}
          </dl>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Messages title="Errors" items={scan.errors} tone="error" />
        <Messages title="Warnings" items={scan.warnings} tone="warning" />
      </div>
    </div>
  );
}

export function LiveScanDetail({ initial }: { initial: ScanView }) {
  const { organization } = useWorkspace();
  const { scan, error } = useLiveScan(organization.id, initial.id, initial);
  if (!scan) return <p className="text-muted-foreground">This scan no longer exists.</p>;
  return (
    <div className="space-y-4">
      {error && (
        <Alert>
          <WifiOffIcon aria-hidden />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ScanDetailView scan={scan} />
    </div>
  );
}
