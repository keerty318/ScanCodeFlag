/**
 * Minimal glob matching for include/exclude settings:
 *   **  any number of path segments    *  any chars except "/"
 *   ?   one char except "/"            {a,b}  alternatives
 */
const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached) return cached;
  let re = "";
  let inGroup = false;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") re += "[^/]";
    else if (ch === "{") {
      inGroup = true;
      re += "(?:";
    } else if (ch === "}" && inGroup) {
      inGroup = false;
      re += ")";
    } else if (ch === "," && inGroup) re += "|";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const regex = new RegExp(`^${re}$`);
  cache.set(glob, regex);
  return regex;
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}
