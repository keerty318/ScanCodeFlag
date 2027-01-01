import { fnv1a } from "@/domain/data/ids";
import type { ValidatedRow } from "@/domain/usage/validate";

export interface UsageAggregateDraft {
  id: string;
  flagKey: string;
  environment: string;
  repositoryId: string | null;
  evaluations: number;
  enabledEvaluations: number;
  disabledEvaluations: number;
  uniqueActors: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** Hard cap on distinct (flag, environment, repository) combinations per import. */
export const MAX_AGGREGATES = 20_000;

/**
 * Collapses rows into per (flag, environment, repository) totals. Actor ids
 * are only used to count unique actors in memory; they are not returned.
 */
export function aggregateUsage(rows: ValidatedRow[]): UsageAggregateDraft[] {
  const groups = new Map<string, UsageAggregateDraft & { actors: Set<string> }>();
  for (const row of rows) {
    const key = `${row.flagKey}\u0000${row.environment}\u0000${row.repositoryId ?? ""}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        id: `${fnv1a(key)}${fnv1a(`${key}#`)}`,
        flagKey: row.flagKey,
        environment: row.environment,
        repositoryId: row.repositoryId,
        evaluations: 0,
        enabledEvaluations: 0,
        disabledEvaluations: 0,
        uniqueActors: 0,
        firstSeenAt: row.timestamp,
        lastSeenAt: row.timestamp,
        actors: new Set(),
      };
      groups.set(key, g);
    }
    g.evaluations += row.evaluationCount;
    if (row.enabled) g.enabledEvaluations += row.evaluationCount;
    else g.disabledEvaluations += row.evaluationCount;
    if (row.userOrActorId) g.actors.add(row.userOrActorId);
    if (row.timestamp < g.firstSeenAt) g.firstSeenAt = row.timestamp;
    if (row.timestamp > g.lastSeenAt) g.lastSeenAt = row.timestamp;
  }
  return [...groups.values()].map(({ actors, ...g }) => ({ ...g, uniqueActors: actors.size }));
}
