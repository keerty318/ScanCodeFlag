import "server-only";
import { jsonConsoleLogger } from "@/domain/scans/logger";
import { syncUserProfile, type ProfileSource } from "@/domain/organizations/user-profile";
import { createAdminDataStore } from "@/lib/firebase/server/admin-data-store";

/**
 * Creates or refreshes users/{uid} after a successful sign-in. Never throws:
 * the profile is not needed to authorize requests, so a failure is logged
 * and sign-in continues.
 */
export async function ensureUserProfile(user: ProfileSource): Promise<void> {
  try {
    await syncUserProfile(createAdminDataStore(), user);
  } catch (error) {
    jsonConsoleLogger.log({
      severity: "ERROR",
      message: "Failed to sync user profile",
      uid: user.uid,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
