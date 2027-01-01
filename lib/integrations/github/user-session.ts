import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";

/**
 * The short GitHub user session for choosing repositories to import.
 *
 * After GitHub authenticates the user (GitHub App user authorization), the
 * user's token is kept only here: AES-256-GCM-encrypted in an httpOnly,
 * SameSite=Lax cookie, for at most 15 minutes, bound to the Firebase user,
 * the organization and the installation. It is never written to Firestore,
 * never readable by browser code, and revoked on GitHub when the import ends.
 * The key is derived (HKDF) from GITHUB_STATE_SECRET with its own label.
 */

export const GITHUB_SESSION_COOKIE = "scf_github_session";
export const GITHUB_SESSION_TTL_MS = 15 * 60 * 1000;

const sessionSchema = z.object({
  v: z.literal(1),
  token: z.string().min(1).max(500),
  githubUserId: z.string().regex(/^\d{1,20}$/),
  githubLogin: z.string().min(1).max(100),
  uid: z.string().min(1).max(128),
  organizationId: z.string().min(1).max(128),
  installationId: z.string().regex(/^\d{1,20}$/),
  match: z.enum(["match", "mismatch", "unverified", "none"]),
  exp: z.number().int(),
});
export type GitHubUserSession = z.infer<typeof sessionSchema>;

function keyFor(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", "scancodeflag/github-user-session/v1", 32));
}

export function sealGitHubSession(secret: string, session: Omit<GitHubUserSession, "v" | "exp">, now: Date = new Date()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret), iv);
  const plain = JSON.stringify({ ...session, v: 1, exp: now.getTime() + GITHUB_SESSION_TTL_MS } satisfies GitHubUserSession);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/**
 * Opens a sealed session for exactly this user and organization; null when it
 * was tampered with, sealed with another key, expired, or belongs to someone else.
 */
export function openGitHubSession(secret: string, sealed: string | undefined, expected: { uid: string; organizationId: string }, now: Date = new Date()): GitHubUserSession | null {
  if (!sealed) return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((p) => Buffer.from(p, "base64url")) as [Buffer, Buffer, Buffer];
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    const session = sessionSchema.parse(JSON.parse(plain));
    if (session.exp <= now.getTime()) return null;
    if (session.uid !== expected.uid || session.organizationId !== expected.organizationId) return null;
    return session;
  } catch {
    return null;
  }
}

export function sessionCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge: Math.floor(GITHUB_SESSION_TTL_MS / 1000) };
}

/**
 * Several App installations are reachable by the GitHub user who just
 * authorized (their own account, organizations): the organization has none
 * linked yet, so the user picks one. Until then the token and the
 * installations GitHub reported are kept here, sealed like the session, bound
 * to the Firebase user and organization, for at most 15 minutes. The choice is
 * accepted only from this list, and checked with GitHub again.
 */
export const GITHUB_CHOICE_COOKIE = "scf_github_choice";

const choiceSchema = z.object({
  v: z.literal(1),
  kind: z.literal("installation_choice"),
  token: z.string().min(1).max(500),
  githubUserId: z.string().regex(/^\d{1,20}$/),
  githubLogin: z.string().min(1).max(100),
  uid: z.string().min(1).max(128),
  organizationId: z.string().min(1).max(128),
  candidates: z
    .array(z.object({ id: z.string().regex(/^\d{1,20}$/), accountLogin: z.string().max(100).nullable() }))
    .min(2)
    .max(50),
  exp: z.number().int(),
});
export type GitHubInstallationChoice = z.infer<typeof choiceSchema>;

function choiceKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", "scancodeflag/github-installation-choice/v1", 32));
}

export function sealInstallationChoice(secret: string, choice: Omit<GitHubInstallationChoice, "v" | "kind" | "exp">, now: Date = new Date()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", choiceKey(secret), iv);
  const plain = JSON.stringify({ ...choice, v: 1, kind: "installation_choice", exp: now.getTime() + GITHUB_SESSION_TTL_MS } satisfies GitHubInstallationChoice);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/** Opens a sealed choice for exactly this user and organization; null when tampered with, expired or someone else's. */
export function openInstallationChoice(secret: string, sealed: string | undefined, expected: { uid: string; organizationId: string }, now: Date = new Date()): GitHubInstallationChoice | null {
  if (!sealed) return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((p) => Buffer.from(p, "base64url")) as [Buffer, Buffer, Buffer];
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", choiceKey(secret), iv);
    decipher.setAuthTag(tag);
    const choice = choiceSchema.parse(JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")));
    if (choice.exp <= now.getTime()) return null;
    if (choice.uid !== expected.uid || choice.organizationId !== expected.organizationId) return null;
    return choice;
  } catch {
    return null;
  }
}
