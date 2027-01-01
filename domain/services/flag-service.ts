import { flagIdForKey } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import {
  arrayUnion,
  serverTimestamp,
  writeInBatches,
  type DataStore,
} from "@/domain/data/store";
import {
  FLAG_STATUSES,
  curateFlagInputSchema,
  flagObservationSchema,
  type FeatureFlag,
  type FlagObservation,
  type FlagStatus,
  type Scan,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { authorize, notFound, parseInput, type Actor } from "@/domain/services/access";
import { flagStateDoc, type FlagState } from "@/domain/scans/artifacts";

/** Latest deterministic health of one flag, written at the end of a scan. */
export interface FlagHealthUpdate {
  flagKey: string;
  healthClassification: FeatureFlag["healthClassification"];
  score: number;
  risk: FeatureFlag["risk"];
  confidence: number;
  languages: string[];
  detectionMethods: string[];
  evaluationCount: number;
  scanId: string;
}

type ParsedObservation = ReturnType<typeof flagObservationSchema.parse>;

/** Merges observations of the same key into one write. */
function groupByKey(observations: ParsedObservation[]) {
  const grouped = new Map<
    string,
    {
      key: string;
      repositoryIds: Set<string>;
      branches: Set<string>;
      environments: Set<string>;
      referenceCount: number;
      lastUsageDate: Date | null;
      source: ParsedObservation["source"];
    }
  >();
  for (const o of observations) {
    const g = grouped.get(o.key) ?? {
      key: o.key,
      repositoryIds: new Set<string>(),
      branches: new Set<string>(),
      environments: new Set<string>(),
      referenceCount: 0,
      lastUsageDate: null,
      source: o.source,
    };
    if (o.repositoryId) g.repositoryIds.add(o.repositoryId);
    if (o.branch) g.branches.add(o.branch);
    if (o.environment) g.environments.add(o.environment);
    g.referenceCount += o.referenceCount;
    if (o.lastUsageDate && (!g.lastUsageDate || o.lastUsageDate > g.lastUsageDate)) g.lastUsageDate = o.lastUsageDate;
    grouped.set(o.key, g);
  }
  return [...grouped.values()];
}

/**
 * Feature flag records. Observations from scans/imports are written with
 * batched writes (idempotent: deterministic ids + arrayUnion), curation is a
 * maintainer action.
 */
export class FlagService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
  ) {}

  /**
   * What the flag's latest scan recorded: the scan (repository, branch,
   * commit, SDKs) and the flag's state in it (references, declarations,
   * related flags, analysis). Null when the flag hasn't been scanned or the
   * records are gone. Callers check `flags.read` for the organization.
   */
  async latestScanEvidence(organizationId: string, flagId: string): Promise<{ scanId: string; scan: Scan; state: FlagState } | null> {
    const flag = await this.repos.flags.get(organizationId, flagId);
    const scanId = flag?.data.lastScanId;
    if (!scanId) return null;
    const [scan, state] = await Promise.all([this.repos.scans.get(organizationId, scanId), this.store.get(flagStateDoc(organizationId, scanId, flagId))]);
    return scan && state ? { scanId, scan: scan.data, state: state.data } : null;
  }

  /**
   * Upserts flags from scan/import observations in ≤500-write batches.
   * New flags are created with defaults; existing ones get merged arrays,
   * refreshed counts and timestamps, and keep their curated fields.
   */
  async recordObservations(
    organizationId: string,
    input: FlagObservation[],
  ): Promise<{ created: number; updated: number; batches: number }> {
    const observations = input.map((o) => parseInput(flagObservationSchema, o));
    const groups = groupByKey(observations);
    const existing = await this.repos.flags.getMany(
      organizationId,
      groups.map((g) => flagIdForKey(g.key)),
    );

    let created = 0;
    const batches = await writeInBatches(this.store, groups, (batch, g) => {
      const id = flagIdForKey(g.key);
      const ref = this.repos.flags.ref(organizationId, id);
      const prev = existing.get(id);
      const fromScan = g.source === "scan";
      if (!prev) {
        created++;
        const doc: Record<keyof FeatureFlag, unknown> = {
          organizationId,
          key: g.key,
          name: g.key,
          description: "",
          classification: "unknown",
          status: "active",
          risk: "low",
          score: 0,
          source: g.source,
          repositoryIds: [...g.repositoryIds],
          branches: [...g.branches],
          environments: [...g.environments],
          tags: [],
          owner: null,
          referenceCount: g.referenceCount,
          lastUsageDate: g.lastUsageDate,
          lastSeenAt: fromScan ? serverTimestamp() : null,
          firstSeenAt: serverTimestamp(),
          healthClassification: "unknown",
          confidence: 0,
          languages: [],
          detectionMethods: [],
          evaluationCount: 0,
          lastScanId: null,
          lastAnalyzedAt: null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        batch.create(ref, doc as never);
      } else {
        const newer =
          g.lastUsageDate && (!prev.data.lastUsageDate || g.lastUsageDate > prev.data.lastUsageDate)
            ? g.lastUsageDate
            : undefined;
        batch.update(ref, {
          repositoryIds: g.repositoryIds.size ? arrayUnion(...g.repositoryIds) : undefined,
          branches: g.branches.size ? arrayUnion(...g.branches) : undefined,
          environments: g.environments.size ? arrayUnion(...g.environments) : undefined,
          referenceCount: fromScan ? g.referenceCount : undefined,
          lastUsageDate: newer,
          lastSeenAt: fromScan ? serverTimestamp() : undefined,
          // A removed flag that shows up in code again is active again.
          status: fromScan && prev.data.status === "removed" ? "active" : undefined,
          updatedAt: serverTimestamp(),
        });
      }
    });
    return { created, updated: groups.length - created, batches };
  }

  /**
   * Stores each flag's latest deterministic health (classification, score,
   * risk, confidence) for the dashboard and /flags. Unknown keys are skipped.
   */
  async recordHealth(organizationId: string, updates: FlagHealthUpdate[]): Promise<{ updated: number }> {
    const existing = await this.repos.flags.getMany(organizationId, updates.map((u) => flagIdForKey(u.flagKey)));
    const known = updates.filter((u) => existing.has(flagIdForKey(u.flagKey)));
    await writeInBatches(this.store, known, (batch, u) => {
      batch.update(this.repos.flags.ref(organizationId, flagIdForKey(u.flagKey)), {
        healthClassification: u.healthClassification,
        score: u.score,
        risk: u.risk,
        confidence: u.confidence,
        languages: u.languages.slice(0, 20),
        detectionMethods: u.detectionMethods.slice(0, 20),
        evaluationCount: u.evaluationCount,
        lastScanId: u.scanId,
        lastAnalyzedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    return { updated: known.length };
  }

  async curate(actor: Actor, organizationId: string, flagId: string, input: unknown): Promise<void> {
    const changes = parseInput(curateFlagInputSchema, input);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "flags.manage", tx);
      const flag = (await this.repos.flags.get(organizationId, flagId, tx)) ?? notFound("Flag");
      tx.update(this.repos.flags.ref(organizationId, flagId), { ...changes, updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "flag.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "flag", id: flagId },
        metadata: { flagKey: flag.data.key, fields: Object.keys(changes).sort().join(",") },
      });
    });
  }

  /** Lifecycle status set by analysis or by a maintainer. */
  async setStatus(actor: Actor, organizationId: string, flagId: string, status: FlagStatus): Promise<void> {
    if (!FLAG_STATUSES.includes(status)) throw new ServiceError("invalid-argument", "Unknown flag status.");
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "flags.manage", tx);
      const flag = (await this.repos.flags.get(organizationId, flagId, tx)) ?? notFound("Flag");
      tx.update(this.repos.flags.ref(organizationId, flagId), { status, updatedAt: serverTimestamp() });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "flag.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "flag", id: flagId },
        metadata: { flagKey: flag.data.key, from: flag.data.status, to: status },
      });
    });
  }
}
