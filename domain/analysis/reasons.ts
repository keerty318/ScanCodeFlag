/**
 * Stable reason codes and their templated messages. Codes are what tests,
 * filters and the UI key on; messages are what people read. Every
 * classification and safety decision cites at least one code.
 */

type Params = Record<string, string | number>;

export const REASONS = {
  // ---- data quality
  INSUFFICIENT_DATA: "Not enough data to judge this flag: {detail}.",
  NO_CODE_SCAN: "No code scan has run yet.",
  NO_USAGE_DATA: "No usage data has been imported.",
  SPARSE_USAGE: "Only {evaluations} evaluations recorded (below the {min} needed for usage-based decisions).",

  // ---- code
  NO_CODE_REFERENCES: "The flag is not referenced anywhere in scanned code.",
  CODE_REFERENCES: "Referenced {count} time(s) in {files} file(s).",
  ONLY_ON_FEATURE_BRANCHES: "Only referenced on non-default branches, so it is likely still in development.",
  HIGH_COMPLEXITY: "Spread across {count} references in {files} files, so removal touches a lot of code.",
  NEGATED_REFERENCES: "{count} reference(s) use the flag negated, so removal must keep the right branch.",

  // ---- usage
  NEVER_EVALUATED: "No evaluations in the last {days} days of usage data.",
  INACTIVE: "Last evaluated {days} days ago (stale after {staleAfter} days).",
  RECENTLY_EVALUATED: "Evaluated {days} days ago.",
  LOW_USAGE: "Low usage: about {perDay} evaluations per day.",
  PERMANENTLY_ENABLED: "Served as ON for {ratio} of {evaluations} production evaluations.",
  PERMANENTLY_DISABLED: "Served as OFF for {ratio} of {evaluations} production evaluations.",
  MIXED_VALUES: "Still serving both values in production ({ratio} ON), so it is actively in use.",
  NOT_IN_PRODUCTION: "Evaluated in {environments} but not in production.",
  MULTIPLE_ENVIRONMENTS: "Evaluated in {count} environments.",

  // ---- age & repository
  OLD_FLAG: "Created {days} days ago.",
  NEW_FLAG: "Created {days} days ago, which is recent.",
  REPOSITORY_INACTIVE: "Repository last changed {days} days ago.",
  REPOSITORY_ARCHIVED: "Repository is archived.",
  REPOSITORY_ACTIVE: "Repository has {commits} commits in the last 90 days.",

  // ---- risk
  KILL_SWITCH: "This is a {type} flag. These are meant to live long, so they are not cleaned up automatically.",
  FALLBACK_MISMATCH: "Code falls back to {fallback} but production serves {served}, so removing the flag call would change behaviour.",
  FALLBACK_UNKNOWN: "The code's fallback value could not be determined statically.",
  LONG_RUNNING_EXPERIMENT: "Serving mixed values for over {days} days. Consider concluding the experiment.",
  NO_OWNER: "No owner is assigned.",
  OPEN_REFERENCES: "{count} open issue(s) or pull request(s) reference this flag.",

  // ---- code evidence beyond production references
  ONLY_TEST_REFERENCES: "Only test code references the flag ({count} reference(s)); production code doesn't read it.",
  TEST_REFERENCES: "{count} reference(s) are in tests.",
  DECLARED_IN_CONFIG: "Declared in configuration ({locations}).",
  DYNAMIC_REFERENCES_PRESENT: "{files} file(s) read flags with keys the scanner can't resolve, so this flag may still be read dynamically.",
  ABANDONED_NEEDS_USAGE: "Old and otherwise stale, but without usage data inactivity can't be proven, so it is not classified Abandoned.",

  // ---- score
  SCORE_ABOVE_ABANDONED: "Staleness score {score} is at or above the Abandoned threshold ({threshold}).",
  SCORE_ABOVE_STALE: "Staleness score {score} is at or above the Possibly Stale threshold ({threshold}).",
  SCORE_BELOW_STALE: "Staleness score {score} is below the Possibly Stale threshold ({threshold}).",
} as const;

export type ReasonCode = keyof typeof REASONS;

export interface Reason {
  code: ReasonCode;
  message: string;
}

export function reason(code: ReasonCode, params: Params = {}): Reason {
  const message = REASONS[code].replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? `{${key}}`));
  return { code, message };
}

/** Safety gates that block automatic cleanup. */
export const SAFETY_BLOCKERS = {
  NOT_REMOVABLE_CLASSIFICATION: "Only Abandoned or Unused flags can be cleaned up automatically.",
  RISK_NOT_LOW: "Risk level is above low.",
  LOW_CONFIDENCE: "Confidence is below the automatic-cleanup minimum.",
  STATE_NOT_PERMANENT: "Production value isn't proven permanent, so it's unclear which code path to keep.",
  FALLBACK_NOT_SAFE: "The code fallback doesn't match (or can't be compared with) the value production serves.",
  PROTECTED_FLAG_TYPE: "Kill switches, permissions and operational flags are never auto-removed.",
  TOO_MANY_REFERENCES: "Too many code references for an automatic change.",
  NEGATED_USAGE: "Negated references need a human to confirm the remaining branch.",
  OPEN_REFERENCES: "Open issues or pull requests mention the flag.",
  RECENT_ACTIVITY: "The flag was evaluated or changed recently.",
  DYNAMIC_REFERENCES: "Some code reads flags with dynamic keys; it can't be proven that none of them reads this flag.",
  TEST_REFERENCES_REMAIN: "Tests still reference the flag and must be updated as part of the cleanup.",
} as const;

export type SafetyBlocker = keyof typeof SAFETY_BLOCKERS;
