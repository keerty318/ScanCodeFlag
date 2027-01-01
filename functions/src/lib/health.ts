export interface HealthReport {
  status: "ok";
  service: "feature-flag-manager-functions";
  version: string;
  timestamp: string;
}

/** Pure health payload builder, kept separate from the HTTP trigger for testing. */
export function buildHealthReport(version: string, now: Date = new Date()): HealthReport {
  return {
    status: "ok",
    service: "feature-flag-manager-functions",
    version,
    timestamp: now.toISOString(),
  };
}
