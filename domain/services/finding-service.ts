import { findingIdFor, flagIdForKey } from "@/domain/data/ids";
import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, writeInBatches, type DataStore } from "@/domain/data/store";
import {
  CLEANUP_ELIGIBLE,
  FINDING_TRANSITIONS,
  MAX_SNOOZE_DAYS,
  canTransition,
  effectiveClassification,
  findingActionInputSchema,
  findingDraftSchema,
  overrideClassificationInputSchema,
  type AuditAction,
  type Finding,
  type FindingAction,
  type FindingDraft,
  type FindingStatus,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import type { Permission } from "@/domain/rbac/roles";
import { assertTransition, authorize, notFound, parseInput, type Actor } from "@/domain/services/access";

/** Bulk triage limit per request (one read + one write each). */
export const MAX_BULK_TRIAGE = 1000;

const DAY_MS = 24 * 3600 * 1000;

const ACTION_STATUS: Record<FindingAction, FindingStatus> = {
  review: "reviewed",
  ignore: "ignored",
  snooze: "snoozed",
  reopen: "open",
  approve_cleanup: "approved",
  reject_cleanup: "rejected",
};

const ACTION_PERMISSION: Record<FindingAction, Permission> = {
  review: "findings.manage",
  ignore: "findings.manage",
  snooze: "findings.manage",
  reopen: "findings.manage",
  approve_cleanup: "cleanup.approve",
  reject_cleanup: "cleanup.approve",
};

const ACTION_AUDIT: Record<FindingAction, AuditAction> = {
  review: "finding.reviewed",
  ignore: "finding.ignored",
  snooze: "finding.snoozed",
  reopen: "finding.reopened",
  approve_cleanup: "cleanup.approved",
  reject_cleanup: "cleanup.rejected",
};

/** Statuses bulk triage may set (the others need per-finding input or checks). */
export const BULK_STATUSES = ["reviewed", "ignored", "open"] as const satisfies readonly FindingStatus[];

/**
 * Findings produced by deterministic analysis, plus the human triage workflow.
 * Analysis writes are idempotent (deterministic ids) and never touch triage
 * state; every triage change is written here, server-side, with an audit entry.
 */
export class FindingService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Writes detector output with batched writes. New findings open; existing
   * ones get fresh analysis fields but keep their triage state, except that
   * resolved findings detected again (a regression) and expired snoozes reopen.
   */
  async recordDrafts(organizationId: string, input: FindingDraft[]): Promise<{ created: number; updated: number; reopened: number }> {
    const drafts = input.map((d) => parseInput(findingDraftSchema, d));
    const withIds = drafts.map((d) => {
      const flagId = flagIdForKey(d.flagKey);
      return { draft: d, flagId, id: findingIdFor(d.type, flagId, d.repositoryId, d.branch) };
    });
    const existing = await this.repos.findings.getMany(organizationId, withIds.map((w) => w.id));
    const now = this.now();

    let created = 0;
    let reopened = 0;
    await writeInBatches(this.store, withIds, (batch, { draft, flagId, id }) => {
      const ref = this.repos.findings.ref(organizationId, id);
      const analysis = {
        classification: draft.classification,
        risk: draft.risk,
        score: draft.score,
        explanation: draft.explanation,
        evidence: draft.evidence,
        environment: draft.environment,
        scanId: draft.scanId,
        lastUsageDate: draft.lastUsageDate,
        healthClassification: draft.healthClassification,
        confidence: draft.confidence,
        reasonCodes: draft.reasonCodes,
        recommendedAction: draft.recommendedAction,
        automaticCleanupSafe: draft.automaticCleanupSafe,
        requiresManualReview: draft.requiresManualReview,
        scoreBreakdown: draft.scoreBreakdown,
        sourceReferences: draft.sourceReferences,
        referenceCount: draft.referenceCount,
        languages: draft.languages,
        detectionMethods: draft.detectionMethods,
        environments: draft.environments,
        usageSummary: draft.usageSummary,
        evidenceItems: draft.evidenceItems,
        safetyBlockers: draft.safetyBlockers,
        permanentState: draft.permanentState,
        lastDetectedAt: draft.lastDetectedAt,
        aiSummary: draft.aiSummary,
        aiAnalysis: draft.aiAnalysis,
        updatedAt: serverTimestamp(),
      };
      const prev = existing.get(id);
      if (!prev) {
        created++;
        const doc: Record<keyof Finding, unknown> = {
          organizationId,
          flagId,
          flagKey: draft.flagKey,
          repositoryId: draft.repositoryId,
          branch: draft.branch,
          type: draft.type,
          status: "open",
          assigneeUid: null,
          statusChangedBy: null,
          statusChangedAt: null,
          statusReason: null,
          snoozedUntil: null,
          classificationOverride: null,
          cleanupDecision: null,
          createdAt: serverTimestamp(),
          ...analysis,
        };
        batch.create(ref, doc as never);
        return;
      }
      const snoozeExpired = prev.data.status === "snoozed" && (!prev.data.snoozedUntil || prev.data.snoozedUntil <= now);
      if (prev.data.status === "resolved" || snoozeExpired) {
        reopened++;
        batch.update(ref, {
          ...analysis,
          status: "open",
          statusReason: null,
          snoozedUntil: null,
          cleanupDecision: null,
          statusChangedBy: null,
          statusChangedAt: serverTimestamp(),
        });
      } else {
        batch.update(ref, analysis);
      }
    });
    return { created, updated: withIds.length - created, reopened };
  }

  /**
   * Applies one triage action. Approve/reject need `cleanup.approve`; the rest
   * need `findings.manage`. Cleanup can only be approved when the effective
   * classification is Possibly Stale, Abandoned or Unused.
   */
  async act(actor: Actor, organizationId: string, findingId: string, input: unknown): Promise<{ status: FindingStatus; changed: boolean }> {
    const data = parseInput(findingActionInputSchema, input);
    const target = ACTION_STATUS[data.action];
    const now = this.now();
    if (data.action === "snooze") {
      if (Number.isNaN(data.until.getTime()) || data.until <= now) {
        throw new ServiceError("invalid-argument", "Snooze until a date in the future.");
      }
      if (data.until.getTime() - now.getTime() > MAX_SNOOZE_DAYS * DAY_MS) {
        throw new ServiceError("invalid-argument", `Snooze for at most ${MAX_SNOOZE_DAYS} days.`);
      }
    }
    const reason = "reason" in data ? data.reason : (data.note ?? null) || null;

    return this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, ACTION_PERMISSION[data.action], tx);
      const finding = (await this.repos.findings.get(organizationId, findingId, tx)) ?? notFound("Finding");
      const current = finding.data.status;

      // Repeating an action is a no-op, except re-snoozing, which moves the date.
      if (current === target && data.action !== "snooze") return { status: current, changed: false };
      if (current !== target) assertTransition(FINDING_TRANSITIONS, current, target, "finding");

      if (data.action === "approve_cleanup") {
        const classification = effectiveClassification(finding.data);
        if (!CLEANUP_ELIGIBLE.includes(classification)) {
          throw new ServiceError(
            "conflict",
            "Cleanup can only be approved for flags classified Possibly Stale, Abandoned or Unused. If the analysis is wrong, change the classification first.",
          );
        }
      }

      const decision =
        data.action === "approve_cleanup" || data.action === "reject_cleanup"
          ? { decision: data.action === "approve_cleanup" ? "approved" : "rejected", reason, by: actor.uid, at: now }
          : data.action === "reopen"
            ? null
            : undefined;

      tx.update(this.repos.findings.ref(organizationId, findingId), {
        status: target,
        statusReason: reason,
        snoozedUntil: data.action === "snooze" ? data.until : null,
        cleanupDecision: decision as Finding["cleanupDecision"] | undefined,
        statusChangedBy: actor.uid,
        statusChangedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: ACTION_AUDIT[data.action],
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "finding", id: findingId },
        metadata: {
          flagKey: finding.data.flagKey,
          from: current,
          to: target,
          reason,
          snoozedUntil: data.action === "snooze" ? data.until.toISOString() : null,
        },
      });
      return { status: target, changed: true };
    });
  }

  /**
   * Overrides (or, with `classification: null`, restores) the classification
   * people see. The deterministic result stays in `healthClassification`, and
   * re-scans never clear the override.
   */
  async overrideClassification(actor: Actor, organizationId: string, findingId: string, input: unknown): Promise<void> {
    const data = parseInput(overrideClassificationInputSchema, input);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "findings.manage", tx);
      const finding = (await this.repos.findings.get(organizationId, findingId, tx)) ?? notFound("Finding");
      const before = effectiveClassification(finding.data);
      const override =
        data.classification === null || data.classification === finding.data.healthClassification
          ? null
          : { classification: data.classification, reason: data.reason, by: actor.uid, at: this.now() };
      tx.update(this.repos.findings.ref(organizationId, findingId), {
        classificationOverride: override,
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "finding.classification_changed",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "finding", id: findingId },
        metadata: {
          flagKey: finding.data.flagKey,
          from: before,
          to: override?.classification ?? finding.data.healthClassification,
          deterministic: finding.data.healthClassification,
          reason: data.reason,
        },
      });
    });
  }

  /**
   * Moves many findings to reviewed / ignored / open with batched writes.
   * Findings whose current status can't transition are skipped and reported.
   */
  async bulkTriage(
    actor: Actor,
    organizationId: string,
    findingIds: string[],
    status: (typeof BULK_STATUSES)[number],
    reason: string | null = null,
  ): Promise<{ updated: string[]; skipped: string[] }> {
    if (!(BULK_STATUSES as readonly string[]).includes(status)) {
      throw new ServiceError("invalid-argument", "This status can't be set in bulk.");
    }
    if (status === "ignored" && (reason?.trim().length ?? 0) < 3) {
      throw new ServiceError("invalid-argument", "Give a reason when ignoring findings.");
    }
    const ids = [...new Set(findingIds)];
    if (!ids.length) return { updated: [], skipped: [] };
    if (ids.length > MAX_BULK_TRIAGE) {
      throw new ServiceError("invalid-argument", `Update at most ${MAX_BULK_TRIAGE} findings at a time.`);
    }
    await authorize(this.repos.members, organizationId, actor, "findings.manage");

    const found = await this.repos.findings.getMany(organizationId, ids);
    const updated = ids.filter((id) => {
      const f = found.get(id);
      return f && f.data.status !== status && canTransition(FINDING_TRANSITIONS, f.data.status, status);
    });
    const skipped = ids.filter((id) => !updated.includes(id));

    await writeInBatches(this.store, updated, (batch, id) => {
      batch.update(this.repos.findings.ref(organizationId, id), {
        status,
        statusReason: status === "ignored" ? reason!.trim() : null,
        snoozedUntil: null,
        cleanupDecision: status === "open" ? null : undefined,
        statusChangedBy: actor.uid,
        statusChangedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

    if (updated.length) {
      const batch = this.store.batch();
      stageAuditLog(this.store, batch, {
        organizationId,
        action: "findings.bulk_updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        metadata: { status, count: updated.length, skipped: skipped.length },
      });
      await batch.commit();
    }
    return { updated, skipped };
  }
}
