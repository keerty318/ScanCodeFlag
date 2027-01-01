import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { RepositoryFile, RepositorySource } from "@/domain/detection/sources";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "vendor", "coverage", ".venv", "venv", "__pycache__"]);

/**
 * A local checkout as a RepositorySource (CLI and tests). Symlinks are not
 * followed, so a scan can't escape the root directory.
 */
export class LocalDirectorySource implements RepositorySource {
  constructor(private readonly root: string) {}

  async listFiles(): Promise<RepositoryFile[]> {
    const out: RepositoryFile[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) await walk(full);
        } else if (entry.isFile()) {
          out.push({ path: relative(this.root, full).split(sep).join("/"), size: (await lstat(full)).size });
        }
      }
    };
    await walk(this.root);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(path: string): Promise<string | null> {
    if (path.split("/").includes("..")) return null;
    const buffer = await readFile(join(this.root, path));
    if (buffer.subarray(0, 8192).includes(0)) return null;
    return buffer.toString("utf8");
  }
}
