import type { StorageArea } from "@/lib/firebase/shared/paths";

/**
 * Upload limits per storage area. firebase/storage.rules enforces the same
 * values server-side; client validation exists only for fast feedback.
 */
export interface StorageLimit {
  maxBytes: number;
  contentTypes: readonly string[];
}

const MB = 1024 * 1024;

export const STORAGE_LIMITS: Record<StorageArea | "avatar", StorageLimit> = {
  imports: {
    maxBytes: 10 * MB,
    contentTypes: ["application/json", "text/csv"],
  },
  reports: {
    maxBytes: 25 * MB,
    contentTypes: ["application/json", "application/pdf", "text/csv"],
  },
  avatar: {
    maxBytes: 2 * MB,
    contentTypes: ["image/png", "image/jpeg", "image/webp"],
  },
};

export type UploadCheck = { ok: true } | { ok: false; reason: string };

export function checkUpload(
  area: keyof typeof STORAGE_LIMITS,
  file: { size: number; type: string },
): UploadCheck {
  const limit = STORAGE_LIMITS[area];
  if (file.size <= 0) return { ok: false, reason: "File is empty." };
  if (file.size > limit.maxBytes) {
    return { ok: false, reason: `File exceeds ${Math.round(limit.maxBytes / MB)} MB.` };
  }
  if (!limit.contentTypes.includes(file.type)) {
    return { ok: false, reason: `Unsupported file type: ${file.type || "unknown"}.` };
  }
  return { ok: true };
}
