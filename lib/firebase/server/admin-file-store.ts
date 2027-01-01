import "server-only";
import type { Storage } from "firebase-admin/storage";
import type { FileStore } from "@/domain/data/file-store";
import { getAdminStorage } from "@/lib/firebase/server/admin";

type Bucket = ReturnType<Storage["bucket"]>;

/**
 * Cloud Storage (Admin SDK) implementation of FileStore. Uses the default
 * bucket unless one is supplied (the emulator tests pass their own).
 */
/**
 * The optional report cache (REPORT_STORAGE=firebase), or null: by default no
 * feature needs Cloud Storage, so the app runs on the Firebase Spark plan.
 */
export function optionalReportFileStore(reportStorage: "none" | "firebase"): FileStore | null {
  return reportStorage === "firebase" ? createAdminFileStore() : null;
}

export function createAdminFileStore(getBucket: () => Bucket = () => getAdminStorage().bucket()): FileStore {
  const file = (path: string) => getBucket().file(path);
  return {
    async getMetadata(path) {
      const [exists] = await file(path).exists();
      if (!exists) return null;
      const [meta] = await file(path).getMetadata();
      return { size: Number(meta.size ?? 0), contentType: meta.contentType ?? null };
    },
    async download(path) {
      const [buffer] = await file(path).download();
      return new Uint8Array(buffer);
    },
    async upload(path, data, contentType) {
      await file(path).save(Buffer.from(data), { contentType, resumable: false, metadata: { cacheControl: "private, no-store" } });
    },
    async delete(path) {
      await file(path).delete({ ignoreNotFound: true });
    },
  };
}
