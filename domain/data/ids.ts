/**
 * Deterministic document ids. Using ids derived from natural keys makes
 * writes idempotent (re-running a scan updates instead of duplicating) and
 * lets `create()` enforce uniqueness without a separate index.
 */

/** 32-bit FNV-1a hash as 8 hex chars; stable across runtimes. */
export function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function slugPart(value: string, max: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

/** `github` + `Acme` + `Web.App` → `github-acme-web-app-<hash>` (hash keeps distinct names distinct). */
export function repositoryIdFor(provider: string, owner: string, name: string): string {
  const natural = `${provider}/${owner}/${name}`.toLowerCase();
  return `${slugPart(`${provider}-${owner}-${name}`, 100)}-${fnv1a(natural)}`;
}

/** Flag keys are case-sensitive in most SDKs, so the hash uses the exact key. */
export function flagIdForKey(key: string): string {
  return `${slugPart(key, 100) || "flag"}-${fnv1a(key)}`;
}

/** One code finding per (repository, branch, kind, file, symbol): rescans update it. */
export function codeFindingIdFor(repositoryId: string, branch: string, identity: string): string {
  const natural = `${repositoryId}|${branch}|${identity}`;
  return `code-${fnv1a(natural)}${fnv1a(`${identity}|${branch}|${repositoryId}`)}`;
}

/** One finding per (type, flag, repository, branch). */
export function findingIdFor(type: string, flagId: string, repositoryId: string, branch: string): string {
  return `${type}-${fnv1a(`${type}|${flagId}|${repositoryId}|${branch}`)}${fnv1a(`${branch}|${repositoryId}|${flagId}`)}`;
}
