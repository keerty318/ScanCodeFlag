import { CLIENT_CONFIG_ERROR_CODE } from "@/lib/env/client";
import type { AppError } from "@/types/common";

/**
 * Maps Firebase Auth error codes to user-safe messages. Credential failures
 * share one message so the UI does not reveal whether an account exists.
 */
const INVALID_CREDENTIALS = {
  code: "unauthenticated",
  message: "The email or password is incorrect.",
} as const;
const MISCONFIGURED = {
  code: "unavailable",
  message: "Sign-in is not configured correctly. Contact your administrator.",
} as const;

const MESSAGES: Record<string, Pick<AppError, "code" | "message">> = {
  "auth/invalid-credential": INVALID_CREDENTIALS,
  "auth/invalid-login-credentials": INVALID_CREDENTIALS,
  "auth/wrong-password": INVALID_CREDENTIALS,
  "auth/user-not-found": INVALID_CREDENTIALS,
  "auth/missing-password": { code: "invalid-argument", message: "Enter your password." },
  "auth/missing-email": { code: "invalid-argument", message: "Enter your email address." },
  "auth/invalid-email": { code: "invalid-argument", message: "Enter a valid email address." },
  "auth/email-already-in-use": {
    code: "conflict",
    message: "An account with this email already exists. Try signing in instead.",
  },
  "auth/weak-password": {
    code: "invalid-argument",
    message: "Please choose a stronger password (at least 8 characters).",
  },
  "auth/password-does-not-meet-requirements": {
    code: "invalid-argument",
    message: "Please choose a stronger password that meets the project's password requirements.",
  },
  "auth/user-disabled": {
    code: "permission-denied",
    message: "This account has been disabled. Contact your administrator.",
  },
  "auth/too-many-requests": {
    code: "unavailable",
    message: "Too many attempts. Wait a moment and try again.",
  },
  "auth/network-request-failed": {
    code: "unavailable",
    message: "Network error. Check your connection and try again.",
  },
  "auth/popup-closed-by-user": {
    code: "invalid-argument",
    message: "Google sign-in was cancelled.",
  },
  "auth/user-cancelled": {
    code: "invalid-argument",
    message: "Google sign-in was cancelled.",
  },
  "auth/cancelled-popup-request": {
    code: "invalid-argument",
    message: "Google sign-in was cancelled.",
  },
  "auth/popup-blocked": {
    code: "invalid-argument",
    message: "Your browser blocked the sign-in popup. Allow popups for this site and retry.",
  },
  "auth/account-exists-with-different-credential": {
    code: "conflict",
    message: "This email is registered with a different sign-in method. Use that method instead.",
  },
  "auth/operation-not-allowed": {
    code: "internal",
    message: "This sign-in method is not enabled for the project.",
  },
  "auth/unauthorized-domain": {
    code: "internal",
    message: "This domain is not authorized for sign-in. Add it in the Firebase console.",
  },
  "auth/invalid-api-key": MISCONFIGURED,
  "auth/api-key-not-valid.-please-pass-a-valid-api-key.": MISCONFIGURED,
  "auth/configuration-not-found": MISCONFIGURED,
  "auth/app-not-authorized": MISCONFIGURED,
  "auth/invalid-app-id": MISCONFIGURED,
  [CLIENT_CONFIG_ERROR_CODE]: MISCONFIGURED,
  "auth/internal-error": {
    code: "unavailable",
    message: "The sign-in service is temporarily unavailable. Please try again.",
  },
  "auth/requires-recent-login": {
    code: "unauthenticated",
    message: "Please sign in again to continue.",
  },
};

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function mapAuthError(error: unknown): AppError {
  const code = errorCode(error);
  return (
    (code && MESSAGES[code]) || {
      code: "internal",
      message: "Something went wrong while signing in. Please try again.",
    }
  );
}
