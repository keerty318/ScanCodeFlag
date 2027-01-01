// @vitest-environment node
import { describe, expect, it } from "vitest";
import { orgCollection } from "@/domain/data/collections";
import type { RepositorySource } from "@/domain/detection/sources";
import { defaultPipelinePorts } from "@/domain/scans/defaults";
import { MemoryLogger } from "@/domain/scans/logger";
import type { ScanSourceFactory } from "@/domain/scans/ports";
import { InMemoryScanQueue } from "@/domain/scans/queue";
import { ScanRunner, ScanWorker } from "@/domain/scans/worker";
import { createDomainServices } from "@/domain/services";
import { actors, connectRepo, ORG, setup } from "../support/seed";

/**
 * A scan reads one commit: the branch head is resolved once (and stored as
 * scans.commitSha), then every batch reads that commit, even if the branch
 * moves while the scan runs.
 */

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const file = (key: string) => `export const on = () => isFeatureEnabled("${key}");\n`;

/** A branch with history: OLD has three files; NEW (pushed mid-scan) adds a fourth. */
const SNAPSHOTS: Record<string, Record<string, string>> = {
  [OLD]: { "src/a.ts": file("flag_a"), "src/b.ts": file("flag_b"), "src/c.ts": file("flag_c") },
  [NEW]: {
    "src/0.ts": file("flag_new"),
    "src/a.ts": file("flag_a"),
    "src/b.ts": file("flag_b"),
    "src/c.ts": file("flag_c"),
  },
};

function movingBranch() {
  let head = OLD;
  const opened: string[] = [];
  const sources: ScanSourceFactory = {
    async open(_org, _repo, ref) {
      opened.push(ref);
      const commit = ref === "main" ? head : ref;
      const files = SNAPSHOTS[commit]!;
      const source: RepositorySource = {
        listFiles: async () => Object.entries(files).map(([path, c]) => ({ path, size: c.length })),
        readFile: async (path) => files[path] ?? null,
        revision: async () => commit,
      };
      return source;
    },
  };
  return { sources, opened, push: () => (head = NEW) };
}

async function runScan(sources: ScanSourceFactory, onFirstBatch?: () => void) {
  const { store, now } = setup();
  const queue = new InMemoryScanQueue();
  const services = createDomainServices(store, undefined, now, queue, sources);
  const repositoryId = await connectRepo(services);
  const worker = new ScanWorker({
    store,
    repos: services.repos,
    flags: services.flags,
    findings: services.findings,
    ports: defaultPipelinePorts(store, services.repos, sources, now),
    logger: new MemoryLogger(),
    now,
    config: { batchSize: 1 },
  });
  const runner = new ScanRunner(worker, queue);
  const { scanId } = await services.scans.start(actors.maintainer, ORG, {
    repositoryId,
    branch: "main",
  });
  let steps = 0;
  await queue.drain(async (job) => {
    const result = await runner.runStep(job);
    if (++steps === 2) onFirstBatch?.();
    return result;
  }, 500);
  const scan = (await services.repos.scans.get(ORG, scanId))!.data;
  const flags = (await store.query(orgCollection(ORG, "flags"))).map((f) => f.data.key).sort();
  return { scan, flags };
}

describe("scan commit pinning", () => {
  it("stores the commit SHA and reads every batch at that commit while the branch moves", async () => {
    const branch = movingBranch();
    const { scan, flags } = await runScan(branch.sources, branch.push);

    expect(scan.status).toBe("completed");
    expect(scan.commitSha).toBe(OLD);
    // Only the first open used the branch name; every later batch used the pinned commit.
    expect(branch.opened[0]).toBe("main");
    expect(branch.opened.slice(1).every((ref) => ref === OLD)).toBe(true);
    expect(branch.opened.length).toBeGreaterThan(3);
    // The file pushed mid-scan isn't mixed in, and no file was skipped or repeated.
    expect(flags).toEqual(["flag_a", "flag_b", "flag_c"]);
    expect(scan.filesScanned).toBe(3);
  });

  it("leaves commitSha null for sources that don't know their revision", async () => {
    const files = SNAPSHOTS[OLD]!;
    const sources: ScanSourceFactory = {
      open: async () => ({
        listFiles: async () => Object.entries(files).map(([path, c]) => ({ path, size: c.length })),
        readFile: async (path) => files[path] ?? null,
      }),
    };
    const { scan, flags } = await runScan(sources);
    expect(scan.status).toBe("completed");
    expect(scan.commitSha).toBeNull();
    expect(flags).toEqual(["flag_a", "flag_b", "flag_c"]);
  });
});
