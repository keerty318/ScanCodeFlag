/**
 * Invitation codes are `<orgId>.<token>`. The token is 32 random bytes
 * (base64url); only its SHA-256 is stored, as the invitation document id, so a
 * database leak does not reveal usable invite links.
 */

const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const INVITE_TTL_DAYS = 7;

export interface InviteCode {
  orgId: string;
  token: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateInviteToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashInviteToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function formatInviteCode({ orgId, token }: InviteCode): string {
  return `${orgId}.${token}`;
}

/** Accepts a bare code or a full invite URL containing `?invite=<code>`. */
export function parseInviteCode(input: string): InviteCode | null {
  let value = input.trim();
  if (value.includes("://")) {
    try {
      value = new URL(value).searchParams.get("invite") ?? "";
    } catch {
      return null;
    }
  }
  const [orgId, token, ...rest] = value.split(".");
  if (rest.length || !orgId || !token || !ORG_ID.test(orgId) || !TOKEN.test(token)) return null;
  return { orgId, token };
}

export function inviteUrl(origin: string, code: InviteCode): string {
  const url = new URL("/onboarding", origin);
  url.searchParams.set("invite", formatInviteCode(code));
  return url.toString();
}
