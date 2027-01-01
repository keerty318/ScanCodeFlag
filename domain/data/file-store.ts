/**
 * Server-side object storage used by import processing. Implemented with the
 * Admin SDK (lib/firebase/server/admin-file-store.ts) and in memory for tests.
 */
export interface StoredObjectMetadata {
  size: number;
  contentType: string | null;
}

export interface FileStore {
  getMetadata(path: string): Promise<StoredObjectMetadata | null>;
  download(path: string): Promise<Uint8Array>;
  /** Writes (or replaces) an object. Server-only paths; Storage rules deny clients. */
  upload(path: string, data: Uint8Array, contentType: string): Promise<void>;
  /** Idempotent: deleting a missing object succeeds. */
  delete(path: string): Promise<void>;
}

/** Google Cloud Storage's "The specified bucket does not exist." (HTTP 404 on the bucket). */
export function isMissingBucketError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message } = error as { message?: unknown };
  return typeof message === "string" && /specified bucket does not exist|bucket does not exist/i.test(message);
}
