import type { CustomPattern } from "@/domain/detection/detectors";
import { DetectionEngine } from "@/domain/detection/engine";
import { GENERIC_FLAG_FUNCTIONS } from "@/domain/detection/detectors/generic";
import type { SettingsValues } from "@/domain/models";

/**
 * Builds the engine an organization's scans use, from settings.scanning:
 * include/exclude globs plus extra SDK helper names (custom detector). Names
 * already covered by the generic detector aren't duplicated.
 */
export function engineFromSettings(
  scanning: SettingsValues["scanning"],
  extra: { patterns?: CustomPattern[]; minConfidence?: number } = {},
): DetectionEngine {
  const builtIn = new Set(GENERIC_FLAG_FUNCTIONS);
  const functionNames = scanning.sdkFunctionNames.filter((n) => !builtIn.has(n));
  return new DetectionEngine({
    includeGlobs: scanning.includeGlobs,
    excludeGlobs: scanning.excludeGlobs,
    custom: { functionNames, patterns: extra.patterns },
    minConfidence: extra.minConfidence,
  });
}
