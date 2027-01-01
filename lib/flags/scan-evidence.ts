import { recommendationForResult } from "@/domain/analysis/recommendation";
import type { Scan } from "@/domain/models";
import type { Recommendation } from "@/domain/models/finding";
import type {
  FlagState,
  StateDeclaration,
  StateReference,
  StateRelation,
} from "@/domain/scans/artifacts";

/**
 * What one scan established about a flag, for the flag page. Unknown stays
 * unknown: a provider is only named when a provider-specific detector or a
 * provider-format declaration found it; generic patterns don't imply one.
 */

export const PROVIDER_LABELS: Record<string, string> = {
  launchdarkly: "LaunchDarkly",
  unleash: "Unleash",
  "firebase-remote-config": "Firebase Remote Config",
  configcat: "ConfigCat",
  split: "Split",
  openfeature: "OpenFeature",
  flagsmith: "Flagsmith",
  growthbook: "GrowthBook",
  env: "Environment variable",
};

export interface ProviderEvidence {
  id: string;
  label: string;
  /** How it was established. */
  via: "code" | "declaration";
}

export interface FlagScanEvidence {
  scanId: string;
  repositoryFullName: string;
  branch: string;
  commitSha: string | null;
  scannedAt: Date | null;
  providers: ProviderEvidence[];
  declarations: StateDeclaration[];
  references: StateReference[];
  testReferenceCount: number;
  related: StateRelation[];
  /** Flag SDKs present in the repository's manifests at that commit. */
  sdkDependencies: Scan["sdkDependencies"];
  /** KEEP / REVIEW / CLEANUP from that scan's analysis; null when it wasn't analysed. */
  recommendation: Recommendation | null;
}

const byLocation = <T extends { sourceFile: string; lineNumber: number }>(a: T, b: T) =>
  a.sourceFile.localeCompare(b.sourceFile) || a.lineNumber - b.lineNumber;

export function providersFor(
  state: Pick<FlagState, "references" | "declarations">,
): ProviderEvidence[] {
  const out = new Map<string, ProviderEvidence>();
  const add = (id: string, via: ProviderEvidence["via"]) => {
    const label = PROVIDER_LABELS[id];
    if (label && !out.has(id)) out.set(id, { id, label, via });
  };
  for (const r of state.references) add(r.detectionMethod.split(":")[0]!, "code");
  for (const d of state.declarations) add(d.provider, "declaration");
  return [...out.values()];
}

export function toFlagScanEvidence(scanId: string, scan: Scan, state: FlagState): FlagScanEvidence {
  return {
    scanId,
    repositoryFullName: scan.repositoryFullName,
    branch: scan.branch,
    commitSha: scan.commitSha,
    scannedAt: scan.completedAt ?? scan.startedAt ?? null,
    providers: providersFor(state),
    declarations: [...state.declarations].sort(byLocation),
    references: [...state.references].sort(byLocation),
    testReferenceCount: state.references.filter((r) => r.inTest).length,
    related: [...state.related].sort(
      (a, b) => a.relatedKey.localeCompare(b.relatedKey) || byLocation(a, b),
    ),
    sdkDependencies: scan.sdkDependencies,
    recommendation: state.result ? recommendationForResult(state.result) : null,
  };
}

/** Human description of how a reference uses the flag. */
export function describeUse(r: Pick<StateReference, "conditionalKind" | "negated">): string {
  const kinds: Record<string, string> = {
    if: "if condition",
    "else-if": "else-if condition",
    switch: "switch",
    loop: "loop condition",
    ternary: "ternary",
    logical: "logical expression",
    return: "returned",
    assignment: "assigned",
    argument: "passed as argument",
    none: "read",
  };
  const kind = kinds[r.conditionalKind] ?? r.conditionalKind;
  return r.negated ? `${kind} (negated)` : kind;
}
