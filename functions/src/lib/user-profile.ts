export interface AuthUserRecordLike {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  photoURL?: string | null;
}

export interface UserProfileFields {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

const MAX_DISPLAY_NAME = 120;

function validUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Builds the users/{uid} document fields (timestamps are added by the caller). */
export function buildUserProfile(user: AuthUserRecordLike): UserProfileFields {
  const displayName = user.displayName?.trim().slice(0, MAX_DISPLAY_NAME) || null;
  return {
    uid: user.uid,
    email: user.email?.toLowerCase() ?? null,
    displayName,
    photoURL: validUrl(user.photoURL),
  };
}
