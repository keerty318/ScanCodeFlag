import type {
  DocumentData,
  FirestoreDataConverter,
  QueryDocumentSnapshot,
  SnapshotOptions,
} from "firebase/firestore";
import type { z } from "zod";
import type { WithId } from "@/domain/models";

export class DocumentValidationError extends Error {
  constructor(
    readonly path: string,
    readonly issues: string,
  ) {
    super(`Document ${path} failed validation: ${issues}`);
    this.name = "DocumentValidationError";
  }
}

/**
 * Read-side converter that validates every document against a Zod schema and
 * attaches its id. Pending server timestamps are estimated locally so freshly
 * written documents still parse during latency compensation.
 *
 * Writes are intentionally not modelled here: repositories write explicit
 * field sets so server timestamps and rule-checked fields stay visible.
 */
export function zodConverter<S extends z.ZodType>(
  schema: S,
): FirestoreDataConverter<WithId<z.output<S>>, DocumentData> {
  return {
    toFirestore(model) {
      const data: DocumentData = { ...(model as DocumentData) };
      delete data.id;
      return data;
    },
    fromFirestore(snapshot: QueryDocumentSnapshot, options?: SnapshotOptions) {
      const raw = snapshot.data({ ...options, serverTimestamps: "estimate" });
      const result = schema.safeParse(raw);
      if (!result.success) {
        const issues = result.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        throw new DocumentValidationError(snapshot.ref.path, issues);
      }
      return { ...(result.data as object), id: snapshot.id } as WithId<z.output<S>>;
    },
  };
}
