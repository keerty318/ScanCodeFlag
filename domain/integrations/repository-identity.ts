import {
  ProviderError,
  type ProviderConnection,
  type ProviderRepository,
  type RepoRef,
  type RepositoryProvider,
} from "@/domain/integrations/repository-provider";
import type { Repository } from "@/domain/models";

/** The owner/name now resolves to a different repository than the one that was connected. */
export class RepositoryIdentityError extends ProviderError {
  constructor(fullName: string) {
    super(
      `${fullName} now points to a different GitHub repository than the one that was connected. Disconnect it and connect the repository again.`,
      409,
    );
    this.name = "RepositoryIdentityError";
  }
}

/**
 * Resolves a connected repository through the installation and checks that it
 * is still the same GitHub repository (by its numeric id), so a deleted and
 * re-created, or transferred and replaced, name can't be scanned or changed by
 * mistake. Records without a stored id (older imports) are accepted.
 */
export async function verifyRepositoryIdentity(
  provider: RepositoryProvider,
  connection: ProviderConnection,
  repository: Pick<Repository, "owner" | "name" | "fullName" | "externalId">,
): Promise<{ ref: RepoRef; remote: ProviderRepository }> {
  const remote = await provider.getRepository(connection, {
    owner: repository.owner,
    name: repository.name,
  });
  if (repository.externalId && remote.externalId !== repository.externalId) {
    throw new RepositoryIdentityError(repository.fullName);
  }
  return { ref: { owner: repository.owner, name: repository.name }, remote };
}
