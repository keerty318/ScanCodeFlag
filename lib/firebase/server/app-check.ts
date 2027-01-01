import "server-only";
import { getAppCheck } from "firebase-admin/app-check";
import { getAdminApp } from "@/lib/firebase/server/admin";

export const APP_CHECK_HEADER = "x-firebase-appcheck";

/**
 * Verifies a Firebase App Check token (sent by the browser in the
 * X-Firebase-AppCheck header). Returns false for missing or invalid tokens.
 */
export async function verifyAppCheckToken(token: string | null): Promise<boolean> {
  if (!token || token.length > 4096) return false;
  try {
    await getAppCheck(getAdminApp()).verifyToken(token);
    return true;
  } catch {
    return false;
  }
}
