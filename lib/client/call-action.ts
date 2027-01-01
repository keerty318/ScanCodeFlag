import { unstable_isUnrecognizedActionError } from "next/navigation";
import type { ActionResult } from "@/types/common";

export const STALE_PAGE_MESSAGE =
  "ScanCodeFlag was updated since this page was opened. Reload the page and try again.";
const NETWORK_MESSAGE = "ScanCodeFlag couldn't be reached. Check your connection and try again.";

/**
 * Calls a Server Action from the browser and always settles with an
 * ActionResult, so a thrown call can't leave a button spinning or crash the
 * page. A page loaded before a rebuild or deployment references action ids the
 * server no longer has (Next.js `UnrecognizedActionError`): the fix is a reload,
 * so the user is told exactly that. Other throws (network, aborted request)
 * become a retryable error; the server already logs its own failures.
 */
export async function callAction<T>(
  action: () => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  try {
    return await action();
  } catch (error) {
    if (isStalePageError(error))
      return { ok: false, error: { code: "unavailable", message: STALE_PAGE_MESSAGE } };
    return { ok: false, error: { code: "unavailable", message: NETWORK_MESSAGE } };
  }
}

export function isStalePageError(error: unknown): boolean {
  return unstable_isUnrecognizedActionError(error);
}
