"use client";

import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  onIdTokenChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type Auth,
  type User,
} from "firebase/auth";
import { z } from "zod";
import { getAppCheckToken, getFirebaseAuth } from "@/lib/firebase/client/app";
import { mapAuthError } from "@/services/auth/auth-errors";
import { createSessionClient, type SessionClient } from "@/services/auth/session-client";
import type { AppError, Result } from "@/types/common";

/**
 * Authentication use cases (email/password + Google). Each successful sign-in
 * is exchanged for a server session cookie so Server Components and Route
 * Handlers can authorize requests; sign-out revokes it.
 */

export interface AuthUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  photoURL: string | null;
}

/** Trim and lowercase before validating (Zod 4 runs format checks before .trim()). */
const normalizedEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter a valid email address."));

export const emailCredentialsSchema = z.object({
  email: normalizedEmail,
  password: z.string().min(1, "Enter your password."),
});

export const registrationSchema = z.object({
  displayName: z.string().trim().min(1, "Enter your name.").max(120),
  email: normalizedEmail,
  password: z.string().min(8, "Use at least 8 characters.").max(128, "Use at most 128 characters."),
});

/** Registration form: the same fields plus a confirmation that must match the password. */
export const registrationFormSchema = registrationSchema
  .extend({ confirmPassword: z.string().min(1, "Confirm your password.") })
  .refine((v) => v.password === v.confirmPassword, {
    path: ["confirmPassword"],
    message: "Passwords do not match.",
  });

export type EmailCredentials = z.input<typeof emailCredentialsSchema>;
export type Registration = z.input<typeof registrationSchema>;

export interface AuthService {
  signInWithEmail(credentials: EmailCredentials): Promise<Result<AuthUser>>;
  register(input: Registration): Promise<Result<AuthUser>>;
  signInWithGoogle(): Promise<Result<AuthUser>>;
  sendPasswordReset(email: string): Promise<Result<void>>;
  signOut(): Promise<Result<void>>;
  /**
   * Subscribes to auth state; returns an unsubscribe function. The listener
   * fires once Firebase has restored the persisted session (null = signed
   * out). `onError` reports a configuration or listener failure.
   */
  onAuthStateChanged(
    listener: (user: AuthUser | null) => void,
    onError?: (error: AppError) => void,
  ): () => void;
}

export function toAuthUser(user: User): AuthUser {
  return {
    uid: user.uid,
    email: user.email,
    emailVerified: user.emailVerified,
    displayName: user.displayName,
    photoURL: user.photoURL,
  };
}

function invalid(error: z.ZodError): Result<never> {
  return {
    ok: false,
    error: { code: "invalid-argument", message: error.issues[0]?.message ?? "Invalid input." },
  };
}

export function createAuthService(
  getAuth: () => Auth = getFirebaseAuth,
  session: SessionClient = createSessionClient(fetch, getAppCheckToken),
): AuthService {
  /** Creates the server session; on failure, signs out locally so state stays consistent. */
  async function establishSession(user: User): Promise<Result<AuthUser>> {
    const created = await session.create(await user.getIdToken(true));
    if (!created.ok) {
      await firebaseSignOut(getAuth()).catch(() => undefined);
      return created;
    }
    return { ok: true, value: toAuthUser(user) };
  }

  return {
    async signInWithEmail(credentials) {
      const parsed = emailCredentialsSchema.safeParse(credentials);
      if (!parsed.success) return invalid(parsed.error);
      try {
        const { user } = await signInWithEmailAndPassword(
          getAuth(),
          parsed.data.email,
          parsed.data.password,
        );
        return establishSession(user);
      } catch (error) {
        return { ok: false, error: mapAuthError(error) };
      }
    },

    async register(input) {
      const parsed = registrationSchema.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      try {
        const { user } = await createUserWithEmailAndPassword(
          getAuth(),
          parsed.data.email,
          parsed.data.password,
        );
        await updateProfile(user, { displayName: parsed.data.displayName });
        return establishSession(user);
      } catch (error) {
        return { ok: false, error: mapAuthError(error) };
      }
    },

    async signInWithGoogle() {
      try {
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });
        const { user } = await signInWithPopup(getAuth(), provider);
        return establishSession(user);
      } catch (error) {
        return { ok: false, error: mapAuthError(error) };
      }
    },

    async sendPasswordReset(email) {
      const parsed = emailCredentialsSchema.shape.email.safeParse(email);
      if (!parsed.success) return invalid(parsed.error);
      try {
        await sendPasswordResetEmail(getAuth(), parsed.data);
      } catch (error) {
        const mapped = mapAuthError(error);
        // Do not reveal whether the address is registered.
        if (mapped.code !== "unauthenticated") return { ok: false, error: mapped };
      }
      return { ok: true, value: undefined };
    },

    async signOut() {
      const destroyed = await session.destroy();
      try {
        await firebaseSignOut(getAuth());
      } catch (error) {
        return { ok: false, error: mapAuthError(error) };
      }
      return destroyed;
    },

    onAuthStateChanged(listener, onError) {
      let auth: Auth;
      try {
        auth = getAuth();
      } catch (error) {
        // Missing or invalid Firebase config: report "signed out" (never stay loading) plus the error.
        queueMicrotask(() => {
          onError?.(mapAuthError(error));
          listener(null);
        });
        return () => undefined;
      }
      return onIdTokenChanged(
        auth,
        (user) => listener(user ? toAuthUser(user) : null),
        (error) => {
          onError?.(mapAuthError(error));
          listener(null);
        },
      );
    },
  };
}

let defaultService: AuthService | undefined;

/** Lazily created app-wide instance. */
export function getAuthService(): AuthService {
  defaultService ??= createAuthService();
  return defaultService;
}
