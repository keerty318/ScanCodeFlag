/**
 * Repository-relative paths a patch may read or change. Rejects anything that
 * could address a file outside the repository or the Git metadata: absolute
 * paths, `..` or `.` segments, backslashes, empty segments and control
 * characters.
 */
export function isSafeRepoPath(path: string): boolean {
  if (!path || path.length > 500) return false;
  for (const ch of path) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || ch === "\\") return false;
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  return segments[0] !== ".git";
}
