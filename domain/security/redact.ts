/**
 * Masks values that look like credentials in a line of source code. Used for
 * every code snippet that is persisted (flags, findings, scan artifacts) or
 * sent to the AI provider.
 */

/** `apiKey = "…"`, `token: '…'`, `"client_secret": "…"` (the key may be quoted). */
const SECRET_ASSIGNMENT =
  /((?:api[_-]?key|secret|token|password|passwd|auth|credential|private[_-]?key)\w*["']?\s*[:=]\s*)(["'`])([^"'`]*)\2/gi;
const LONG_OPAQUE = /\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
/** A whole PEM private key (also when cut off before its END line). */
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
/** Well-known credential prefixes too short for LONG_OPAQUE (AWS key ids, OpenAI, GitHub, Slack, Stripe). */
const KNOWN_TOKEN = /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g;
/** `scheme://user:password@host` */
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:)[^\s/@"'`]+@/gi;

export interface RedactOptions {
  /**
   * Identifiers to keep even when they look opaque (e.g. a long flag key).
   * Case-insensitive. A token is kept only when it is (part of) one of these,
   * never merely because it contains one.
   */
  preserve?: readonly string[];
}

export function redactSecrets(code: string, options: RedactOptions = {}): string {
  const keep = (options.preserve ?? []).filter(Boolean).map((k) => k.toLowerCase());
  const kept = (value: string) => keep.some((k) => k.includes(value.toLowerCase()));
  return code
    .replace(PEM_PRIVATE_KEY, "[REDACTED PRIVATE KEY]")
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(KNOWN_TOKEN, (token) => (kept(token) ? token : "[REDACTED]"))
    .replace(SECRET_ASSIGNMENT, (match, lead: string, quote: string, value: string) =>
      value && kept(value) ? match : `${lead}${quote}[REDACTED]${quote}`,
    )
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(LONG_OPAQUE, (token) => (kept(token) ? token : "[REDACTED]"));
}

/** redactSecrets on every string inside a JSON-like value (for AI request payloads). */
export function redactDeep<T>(value: T, options: RedactOptions = {}): T {
  if (typeof value === "string") return redactSecrets(value, options) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => redactDeep(v, options)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, options)])) as T;
  }
  return value;
}
