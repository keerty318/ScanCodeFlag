/**
 * The GitHub username or email a user types before connecting. It only
 * identifies which account they mean: it never authenticates anyone and never
 * grants access. After GitHub authenticates the user, it is compared with the
 * authenticated account so a mismatch can be pointed out. Pure (used by the
 * browser form and the server).
 */

/** GitHub login syntax: letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

export type GitHubAccountInput = { kind: "username"; login: string } | { kind: "email"; email: string };

export function parseGitHubAccountInput(raw: unknown): { ok: true; value: GitHubAccountInput } | { ok: false; error: string } {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { ok: false, error: "Enter your GitHub username or email." };
  if (text.length > 254) return { ok: false, error: "That's too long for a GitHub username or email." };
  if (text.includes("@") && !text.startsWith("@")) {
    return EMAIL.test(text) ? { ok: true, value: { kind: "email", email: text.toLowerCase() } } : { ok: false, error: "That isn't a valid email address." };
  }
  const login = text.replace(/^@/, "");
  if (!GITHUB_LOGIN.test(login)) {
    return { ok: false, error: "GitHub usernames use letters, digits and single hyphens (at most 39 characters), and can't start or end with a hyphen." };
  }
  return { ok: true, value: { kind: "username", login } };
}

/** What the typed name is compared with after authentication (an email only as a SHA-256 hash). */
export type AccountHint = { kind: "username"; login: string } | { kind: "email_sha256"; hash: string };

/**
 * "match": the authenticated account is the one typed. "mismatch": it isn't.
 * "unverified": an email was typed but GitHub didn't share the account's
 * emails, so it can't be confirmed either way. "none": nothing was typed.
 * Never decides access: the authenticated account does.
 */
export type AccountMatch = "match" | "mismatch" | "unverified" | "none";

export function accountMatch(hint: AccountHint | null, identity: { login: string; emailHashes: readonly string[] | null }): AccountMatch {
  if (!hint) return "none";
  if (hint.kind === "username") return hint.login.toLowerCase() === identity.login.toLowerCase() ? "match" : "mismatch";
  if (identity.emailHashes === null) return "unverified";
  return identity.emailHashes.includes(hint.hash) ? "match" : "mismatch";
}
