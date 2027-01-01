/** Discriminated result type used by services instead of throwing across layers. */
export type Result<T, E = AppError> = { ok: true; value: T } | { ok: false; error: E };

export type AppErrorCode =
  | "unauthenticated"
  | "permission-denied"
  | "not-found"
  | "invalid-argument"
  | "conflict"
  | "unavailable"
  | "rate-limited"
  | "internal";

export interface AppError {
  code: AppErrorCode;
  message: string;
}

/** UI async state used by hooks to drive loading / error / empty / success views. */
export type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; error: AppError }
  | { status: "success"; data: T };

/** Serializable result returned by Server Actions to the client. */
export type ActionResult<T = void> = { ok: true; data: T } | { ok: false; error: AppError };
