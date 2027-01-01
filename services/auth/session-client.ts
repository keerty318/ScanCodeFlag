import { z } from "zod";
import type { AppError, AppErrorCode, Result } from "@/types/common";

/** Browser client for /api/auth/session. `fetch` is injectable for tests. */

const SESSION_ENDPOINT = "/api/auth/session";

const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const KNOWN_CODES: readonly AppErrorCode[] = [
  "unauthenticated",
  "permission-denied",
  "not-found",
  "invalid-argument",
  "conflict",
  "unavailable",
  "rate-limited",
  "internal",
];

async function readError(response: Response): Promise<AppError> {
  const parsed = errorBodySchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return { code: "internal", message: `Session request failed (${response.status})` };
  }
  const code = KNOWN_CODES.find((c) => c === parsed.data.error.code) ?? "internal";
  return { code, message: parsed.data.error.message };
}

export interface SessionClient {
  create(idToken: string): Promise<Result<void>>;
  destroy(): Promise<Result<void>>;
}

/**
 * `getAppCheckToken` supplies a Firebase App Check token for sign-in; the
 * server verifies it when APP_CHECK_ENFORCE is on.
 */
export function createSessionClient(
  fetchImpl: typeof fetch = fetch,
  getAppCheckToken: () => Promise<string | null> = async () => null,
): SessionClient {
  async function send(init: RequestInit): Promise<Result<void>> {
    try {
      const response = await fetchImpl(SESSION_ENDPOINT, {
        credentials: "same-origin",
        ...init,
      });
      return response.ok
        ? { ok: true, value: undefined }
        : { ok: false, error: await readError(response) };
    } catch {
      return { ok: false, error: { code: "unavailable", message: "Could not reach the server." } };
    }
  }

  return {
    create: async (idToken) => {
      const appCheckToken = await getAppCheckToken().catch(() => null);
      return send({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
        },
        body: JSON.stringify({ idToken }),
      });
    },
    destroy: () => send({ method: "DELETE" }),
  };
}
