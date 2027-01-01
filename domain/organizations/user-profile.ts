import { collectionRef, docRef, serverTimestamp, type DataStore } from "@/domain/data/store";
import { userProfileSchema, type UserProfile } from "@/domain/models/identity";
import { assertSafeSegment } from "@/lib/firebase/shared/paths";

/**
 * users/{uid}: the signed-in user's profile. Created or refreshed on every
 * sign-in by the session endpoint, so it exists even when the `onUserCreated`
 * Cloud Function is not deployed. Never stores passwords, tokens or secrets.
 */

const MAX_DISPLAY_NAME = 120;

export interface ProfileSource {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export type ProfileFields = Pick<UserProfile, "uid" | "email" | "displayName" | "photoURL">;

const users = collectionRef("users", userProfileSchema);

function httpsUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Normalised profile fields from verified identity claims. */
export function buildProfileFields(source: ProfileSource): ProfileFields {
  return {
    uid: source.uid,
    email: source.email?.trim().toLowerCase() || null,
    displayName: source.displayName?.trim().slice(0, MAX_DISPLAY_NAME) || null,
    photoURL: httpsUrl(source.photoURL),
  };
}

/**
 * Creates the profile, or updates it when identity data changed. The email
 * always follows the identity provider. A display name or photo the user
 * already has is kept (users may rename themselves); missing ones are filled
 * in. Idempotent: running it twice writes nothing the second time.
 */
export async function syncUserProfile(
  store: DataStore,
  source: ProfileSource,
): Promise<"created" | "updated" | "unchanged"> {
  const fields = buildProfileFields(source);
  const ref = docRef(users, assertSafeSegment(fields.uid, "uid"));
  return store.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (!existing) {
      tx.create(ref, { ...fields, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      return "created";
    }
    const next = {
      email: fields.email,
      displayName: existing.data.displayName ?? fields.displayName,
      photoURL: existing.data.photoURL ?? fields.photoURL,
    };
    const changed = (Object.keys(next) as (keyof typeof next)[]).some(
      (k) => next[k] !== existing.data[k],
    );
    if (!changed) return "unchanged";
    tx.update(ref, { ...next, updatedAt: serverTimestamp() });
    return "updated";
  });
}
