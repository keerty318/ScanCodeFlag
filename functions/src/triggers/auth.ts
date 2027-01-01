import { FieldValue } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import * as functionsV1 from "firebase-functions/v1";
import { adminDb } from "../lib/admin.js";
import { paths } from "../lib/paths.js";
import { buildUserProfile } from "../lib/user-profile.js";

// gRPC ALREADY_EXISTS: the event was retried after a successful write.
const ALREADY_EXISTS = 6;

/**
 * Creates users/{uid} when an account is created (email/password or Google).
 * Uses the v1 trigger because v2 offers only blocking auth functions, which
 * require Identity Platform.
 */
export const onUserCreated = functionsV1.auth.user().onCreate(async (user) => {
  try {
    await adminDb()
      .doc(paths.user(user.uid))
      .create({
        ...buildUserProfile(user),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    logger.info("User profile created", { uid: user.uid });
  } catch (error) {
    if ((error as { code?: number }).code === ALREADY_EXISTS) return;
    throw error;
  }
});

/** Removes the profile when the account is deleted. Org memberships are handled by org admins. */
export const onUserDeleted = functionsV1.auth.user().onDelete(async (user) => {
  await adminDb().doc(paths.user(user.uid)).delete();
  logger.info("User profile deleted", { uid: user.uid });
});
