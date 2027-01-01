/**
 * Structured logging for scans. Every entry carries the scan's correlationId
 * so one scan can be followed across queue deliveries and processes. JSON
 * lines with a `severity` field are parsed natively by Google Cloud Logging.
 */
export type Severity = "DEBUG" | "INFO" | "WARNING" | "ERROR";

export interface LogEntry {
  severity: Severity;
  message: string;
  correlationId?: string;
  organizationId?: string;
  scanId?: string;
  stage?: string;
  [field: string]: unknown;
}

export interface StructuredLogger {
  log(entry: LogEntry): void;
}

/** Fields that must never be logged (defence in depth; callers shouldn't pass them). */
const REDACTED = /token|secret|password|authorization|private_?key|credential/i;

export function redact(entry: LogEntry): LogEntry {
  const out: LogEntry = { severity: entry.severity, message: entry.message };
  for (const [key, value] of Object.entries(entry)) {
    if (key === "severity" || key === "message") continue;
    out[key] = REDACTED.test(key) ? "[redacted]" : value;
  }
  return out;
}

export const jsonConsoleLogger: StructuredLogger = {
  log(entry) {
    const line = JSON.stringify({ ...redact(entry), timestamp: new Date().toISOString() });
    if (entry.severity === "ERROR") console.error(line);
    else if (entry.severity === "WARNING") console.warn(line);
    else console.log(line);
  },
};

export class MemoryLogger implements StructuredLogger {
  readonly entries: LogEntry[] = [];
  log(entry: LogEntry) {
    this.entries.push(redact(entry));
  }
}
