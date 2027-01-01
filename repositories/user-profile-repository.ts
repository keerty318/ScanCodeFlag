"use client";

import {
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  type Firestore,
} from "firebase/firestore";
import { z } from "zod";
import { userProfileSchema, type UserProfile, type WithId } from "@/domain/models";
import { getDb } from "@/lib/firebase/client/app";
import { zodConverter } from "@/lib/firebase/client/converters";
import { firestorePaths } from "@/lib/firebase/shared/paths";

const converter = zodConverter(userProfileSchema);

/** Fields a user may change on their own profile; mirrored in firestore.rules. */
export const profileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
});
export type ProfileUpdate = z.input<typeof profileUpdateSchema>;

export interface UserProfileRepository {
  get(uid: string): Promise<WithId<UserProfile> | null>;
  subscribe(
    uid: string,
    onNext: (profile: WithId<UserProfile> | null) => void,
    onError: (error: Error) => void,
  ): () => void;
  update(uid: string, changes: ProfileUpdate): Promise<void>;
}

export function createUserProfileRepository(
  db: () => Firestore = getDb,
): UserProfileRepository {
  const ref = (uid: string) => doc(db(), firestorePaths.user(uid)).withConverter(converter);

  return {
    async get(uid) {
      const snapshot = await getDoc(ref(uid));
      return snapshot.exists() ? snapshot.data() : null;
    },
    subscribe(uid, onNext, onError) {
      return onSnapshot(
        ref(uid),
        (snapshot) => onNext(snapshot.exists() ? snapshot.data() : null),
        onError,
      );
    },
    async update(uid, changes) {
      const data = profileUpdateSchema.parse(changes);
      await updateDoc(doc(db(), firestorePaths.user(uid)), {
        ...data,
        updatedAt: serverTimestamp(),
      });
    },
  };
}
