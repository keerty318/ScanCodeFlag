"use client";

import { createContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  getAuthService,
  type AuthService,
  type AuthUser,
  type EmailCredentials,
  type Registration,
} from "@/services/auth/auth-service";
import type { AppError, Result } from "@/types/common";

/**
 * Client-side view of Firebase Auth (onIdTokenChanged), the single source of
 * truth in the browser. `loading` lasts until Firebase has restored the
 * persisted session: nothing should redirect on client auth state before that.
 *
 * Route protection itself is server-side: proxy.ts redirects requests without
 * a session cookie, and server layouts verify the cookie with the Admin SDK
 * (lib/server/workspace.ts) before rendering, so protected pages never flash
 * for signed-out users and the login page never flashes for signed-in users.
 */
export type AuthState =
  | { status: "loading"; user: null }
  | { status: "authenticated"; user: AuthUser }
  | { status: "unauthenticated"; user: null };

export interface AuthContextValue {
  state: AuthState;
  service: AuthService;
  user: AuthUser | null;
  loading: boolean;
  isAuthenticated: boolean;
  /** Set when Firebase could not be initialised or the auth listener failed. */
  error: AppError | null;
  signIn(credentials: EmailCredentials): Promise<Result<AuthUser>>;
  signUp(input: Registration): Promise<Result<AuthUser>>;
  signInWithGoogle(): Promise<Result<AuthUser>>;
  signOut(): Promise<Result<void>>;
  resetPassword(email: string): Promise<Result<void>>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({
  children,
  service = getAuthService(),
}: {
  children: ReactNode;
  service?: AuthService;
}) {
  const [state, setState] = useState<AuthState>({ status: "loading", user: null });
  const [error, setError] = useState<AppError | null>(null);

  useEffect(
    () =>
      service.onAuthStateChanged(
        (user) =>
          setState(
            user ? { status: "authenticated", user } : { status: "unauthenticated", user: null },
          ),
        setError,
      ),
    [service],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      state,
      service,
      user: state.user,
      loading: state.status === "loading",
      isAuthenticated: state.status === "authenticated",
      error,
      signIn: (credentials) => service.signInWithEmail(credentials),
      signUp: (input) => service.register(input),
      signInWithGoogle: () => service.signInWithGoogle(),
      signOut: () => service.signOut(),
      resetPassword: (email) => service.sendPasswordReset(email),
    }),
    [state, service, error],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
