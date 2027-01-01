import { SettingsRepository, stageAuditLog, type Repositories } from "@/domain/data/repositories";
import type { DataStore } from "@/domain/data/store";
import {
  SETTINGS_SCHEMAS,
  SETTINGS_SECTIONS,
  type AiSettings,
  type SettingsSection,
  type SettingsValues,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { authorize, parseInput, type Actor } from "@/domain/services/access";

export interface SettingsUpdateOptions {
  /**
   * AI section: the admin confirmed that private repository code excerpts may
   * be sent to the AI provider. Required to stop withholding code.
   */
  acknowledgeCodeSharing?: boolean;
}

export const CODE_SHARING_CONSENT_REQUIRED =
  "Confirm that excerpts of this organization's private repository code may be sent to the AI provider before turning off \"Don't send source code\".";

/**
 * Code-sharing consent is recorded only here, from the acting admin, never
 * taken from input. Withholding code again clears it, so a later change needs
 * a new confirmation.
 */
export function applyCodeSharingConsent(
  current: AiSettings,
  merged: AiSettings,
  actorUid: string,
  options: SettingsUpdateOptions,
  now: Date,
): { next: AiSettings; consent: "granted" | "revoked" | "unchanged" } {
  if (merged.redactCode) {
    return { next: { ...merged, codeSharingConsent: null }, consent: current.codeSharingConsent ? "revoked" : "unchanged" };
  }
  if (current.codeSharingConsent) return { next: { ...merged, codeSharingConsent: current.codeSharingConsent }, consent: "unchanged" };
  if (!options.acknowledgeCodeSharing) throw new ServiceError("invalid-argument", CODE_SHARING_CONSENT_REQUIRED);
  return { next: { ...merged, codeSharingConsent: { grantedBy: actorUid, grantedAt: now } }, consent: "granted" };
}

/** Organization settings, one document per section. Admin-only, audited. */
export class SettingsService {
  private readonly settings: SettingsRepository;

  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.settings = new SettingsRepository(store);
  }

  async get<S extends SettingsSection>(actor: Actor, organizationId: string, section: S): Promise<SettingsValues[S]> {
    await authorize(this.repos.members, organizationId, actor, "org.read");
    return this.settings.get(organizationId, section);
  }

  /** Merges a partial update into the current values and validates the result. */
  async update<S extends SettingsSection>(
    actor: Actor,
    organizationId: string,
    section: S,
    changes: Partial<SettingsValues[S]>,
    options: SettingsUpdateOptions = {},
  ): Promise<SettingsValues[S]> {
    if (!SETTINGS_SECTIONS.includes(section)) throw new ServiceError("invalid-argument", "Unknown settings section.");
    return this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "org.manage", tx);
      const current = await this.settings.get(organizationId, section, tx);
      let next = parseInput(SETTINGS_SCHEMAS[section], { ...current, ...changes }) as SettingsValues[S];
      let consent: "granted" | "revoked" | "unchanged" | undefined;
      if (section === "ai") {
        const applied = applyCodeSharingConsent(current as AiSettings, next as AiSettings, actor.uid, options, this.now());
        next = applied.next as SettingsValues[S];
        consent = applied.consent;
      }
      this.settings.write(tx, organizationId, section, next, actor.uid);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "settings.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "settings", id: section },
        metadata: { section, fields: Object.keys(changes).join(","), ...(consent && consent !== "unchanged" ? { codeSharingConsent: consent } : {}) },
      });
      return next;
    });
  }
}
