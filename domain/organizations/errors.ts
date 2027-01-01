import type { AppError, AppErrorCode } from "@/types/common";

/** Expected, user-presentable failure raised by domain services. */
/** Which Git provider failure caused a ServiceError (safe to log and to map to UI messages; never contains details). */
export type ProviderFailureReason = "provider_auth" | "provider_not_found" | "provider_permission" | "rate_limited" | "provider_unavailable" | "provider_validation" | "not_configured";

export class ServiceError extends Error implements AppError {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    readonly reason: ProviderFailureReason | null = null,
    /** HTTP status the provider answered, when there was one. */
    readonly providerStatus: number | null = null,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

export function isServiceError(error: unknown): error is ServiceError {
  return error instanceof ServiceError;
}
