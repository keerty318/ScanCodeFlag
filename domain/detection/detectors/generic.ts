import { DYNAMIC, Q, callPrefix, patternDetector, type PatternDef } from "@/domain/detection/detectors/base";

/** Common in-house flag helper names across JS/TS, Python, Java and Go conventions. */
export const GENERIC_FLAG_FUNCTIONS = [
  "isFeatureEnabled",
  "is_feature_enabled",
  "IsFeatureEnabled",
  "isFlagEnabled",
  "is_flag_enabled",
  "IsFlagEnabled",
  "featureEnabled",
  "feature_enabled",
  "FeatureEnabled",
  "hasFeature",
  "has_feature",
  "HasFeature",
  "isFeatureOn",
  "is_feature_on",
  "useFeatureFlag",
  "useFeature",
  "useFlag",
  "getFeatureFlag",
  "get_feature_flag",
  "GetFeatureFlag",
  "getFlag",
  "get_flag",
  "GetFlag",
  "isToggleEnabled",
  "isToggledOn",
];

/** Receivers that hold flag state: `featureFlags["x"]`, `flags.get("x")`, `flags.x`. */
const FLAG_CONTAINERS = String.raw`(?:featureFlags|feature_flags|FeatureFlags|FEATURE_FLAGS|featureToggles|feature_toggles|flags|features|toggles)`;

/** Members of a flags container that are API/collection methods, not flag names. */
const NON_FLAG_MEMBERS = new Set([
  "length", "size", "keys", "values", "entries", "items", "forEach", "map", "filter", "reduce", "find", "some", "every",
  "get", "set", "has", "add", "delete", "clear", "push", "pop", "includes", "indexOf", "toString", "toJSON", "valueOf",
  "constructor", "prototype", "then", "catch", "isEnabled", "is_enabled", "IsEnabled", "update", "load", "refresh",
  "all", "allFlags", "default", "current", "value", "data", "status", "loading", "error",
]);

const PATTERNS: PatternDef[] = [
  {
    name: "flag-function",
    source: callPrefix(GENERIC_FLAG_FUNCTIONS) + Q + String.raw`\s*[,)]`,
    confidence: 0.85,
    dynamic: callPrefix(GENERIC_FLAG_FUNCTIONS) + DYNAMIC,
  },
  {
    // featureFlags.isEnabled("x"), flags.is_enabled("x")
    name: "container-is-enabled",
    source: String.raw`(?<![\w$])${FLAG_CONTAINERS}\s*\.\s*(?:isEnabled|is_enabled|IsEnabled|isOn|enabled)\s*\(\s*` + Q + String.raw`\s*[,)]`,
    confidence: 0.85,
  },
  {
    // Bare isEnabled("x") — common but generic, so lower confidence.
    name: "is-enabled",
    source: String.raw`(?<![\w$.])(?:isEnabled|is_enabled|IsEnabled)\s*\(\s*` + Q + String.raw`\s*[,)]`,
    confidence: 0.7,
  },
  {
    name: "container-index",
    source: String.raw`(?<![\w$])${FLAG_CONTAINERS}\s*\[\s*` + Q + String.raw`\s*\]`,
    confidence: 0.75,
    dynamic: String.raw`(?<![\w$])${FLAG_CONTAINERS}\s*\[\s*(?<dyn>[A-Za-z_$][\w$.]*\s*\]|\x60[^\x60\n]*\$\{)`,
  },
  {
    name: "container-get",
    source: String.raw`(?<![\w$])${FLAG_CONTAINERS}\s*\.\s*(?:get|getBool|getBoolean|Get|GetBool)\s*\(\s*` + Q + String.raw`\s*[,)]`,
    confidence: 0.8,
  },
  {
    // flags.new_checkout / featureFlags.newCheckout (not a method call)
    name: "container-property",
    source: String.raw`(?<![\w$])${FLAG_CONTAINERS}\s*\??\.\s*(?<ident>[A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()(?!\s*=[^=])`,
    confidence: 0.55,
    accept: (ident) => (NON_FLAG_MEMBERS.has(ident) ? null : ident),
  },
];

export const genericRegexDetector = patternDetector("generic", "Generic flag patterns", "all", PATTERNS);
