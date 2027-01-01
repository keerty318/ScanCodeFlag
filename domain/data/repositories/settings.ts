import { settingsDoc } from "@/domain/data/collections";
import { serverTimestamp, type DataStore, type ReadOps, type WriteOps } from "@/domain/data/store";
import {
  DEFAULT_SETTINGS,
  type SettingsSection,
  type SettingsValues,
} from "@/domain/models";

/**
 * organizations/{organizationId}/settings/{section}. Missing sections resolve
 * to defaults, so organizations work before anyone saves settings.
 */
export class SettingsRepository {
  constructor(private readonly store: DataStore) {}

  async get<S extends SettingsSection>(
    organizationId: string,
    section: S,
    reader: ReadOps = this.store,
  ): Promise<SettingsValues[S]> {
    const snap = await reader.get(settingsDoc(organizationId, section));
    if (!snap) return structuredClone(DEFAULT_SETTINGS[section]);
    const values: Record<string, unknown> = { ...snap.data };
    for (const key of ["organizationId", "section", "updatedAt", "updatedBy"]) delete values[key];
    return values as SettingsValues[S];
  }

  write<S extends SettingsSection>(
    writer: WriteOps,
    organizationId: string,
    section: S,
    values: SettingsValues[S],
    updatedBy: string,
  ): void {
    writer.set(settingsDoc(organizationId, section), {
      ...values,
      organizationId,
      section,
      updatedBy,
      updatedAt: serverTimestamp(),
    } as never);
  }
}
