import { DYNAMIC, Q, callPrefix, patternDetector } from "@/domain/detection/detectors/base";
import type { PreparedFile } from "@/domain/detection/types";

const IMPORT_LINE = /^\s*(?:import|from|using)\b|\brequire\s*\(/;

/**
 * Whether the file imports an SDK matching `sdk` on an import/from/require
 * line of comment-free code. Gates generic receivers like `client`, so the
 * mere mention of a vendor name in a string or comment doesn't count.
 */
const imports = (file: PreparedFile, sdk: RegExp) =>
  file.code.split("\n").some((line) => IMPORT_LINE.test(line) && sdk.test(line));

// ---------------------------------------------------------------- LaunchDarkly

const LD_TYPED = [
  "boolVariation", "stringVariation", "numberVariation", "jsonVariation", "intVariation", "doubleVariation", "floatVariation",
  "boolVariationDetail", "stringVariationDetail", "numberVariationDetail", "jsonVariationDetail",
  "BoolVariation", "StringVariation", "IntVariation", "Float64Variation", "JSONVariation", "BoolVariationDetail",
  "StringVariationDetail", "IntVariationDetail",
  "bool_variation", "string_variation", "variation_detail",
];

export const launchDarklyDetector = patternDetector("launchdarkly", "LaunchDarkly", "all", [
  {
    name: "typed-variation",
    source: callPrefix(LD_TYPED, String.raw`[\w$.()]+`) + Q + String.raw`\s*[,)]`,
    confidence: 0.95,
    dynamic: callPrefix(LD_TYPED, String.raw`[\w$.()]+`) + DYNAMIC,
  },
  {
    // ldClient.variation("key", ...), client.variation(...), ldclient.get().variation(...)
    name: "variation",
    // Receiver may chain accessor hops (`ldclient.get().variation`); each hop starts with a dot (no ambiguity).
    source: String.raw`(?<![\w$])[\w$]*(?:ld|LD|launchdarkly|LaunchDarkly|client|Client)[\w$]*(?:\(\))?(?:\s*\.\s*[\w$]+(?:\(\))?)*?\s*\.\s*(?:variation|variationDetail|variation_detail)\s*\(\s*` + Q + String.raw`\s*[,)]`,
    confidence: 0.95,
  },
  {
    // React SDK: const { newCheckout } = useFlags(); — and flags from useFlags() accessed as ldFlags.x
    name: "use-flags-property",
    source: String.raw`(?<![\w$])(?:ldFlags|ld_flags|launchDarklyFlags)\s*\.\s*(?<ident>[A-Za-z_][\w]*)\b(?!\s*\()`,
    confidence: 0.8,
  },
]);

// ---------------------------------------------------------------- Unleash

const UNLEASH_METHODS = ["isEnabled", "is_enabled", "IsEnabled", "getVariant", "get_variant", "GetVariant"];

export const unleashDetector = patternDetector("unleash", "Unleash", "all", [
  {
    name: "client",
    source: callPrefix(UNLEASH_METHODS, String.raw`(?<![\w$])[\w$]*[Uu]nleash[\w$]*`) + Q + String.raw`\s*[,)]`,
    confidence: 0.95,
    dynamic: callPrefix(UNLEASH_METHODS, String.raw`(?<![\w$])[\w$]*[Uu]nleash[\w$]*`) + DYNAMIC,
  },
  {
    // client.isEnabled("x") in files that use Unleash.
    name: "client-in-unleash-file",
    source: callPrefix(UNLEASH_METHODS, String.raw`(?<![\w$])(?:client|Client)`) + Q + String.raw`\s*[,)]`,
    confidence: 0.85,
    accept: (key, file) => (imports(file, /unleash/i) ? key : null),
  },
  {
    // @unleash/proxy-client-react hooks
    name: "react-hook",
    source: callPrefix(["useFlag", "useVariant"]) + Q + String.raw`\s*[,)]`,
    confidence: 0.9,
    languages: ["javascript", "typescript"],
    accept: (key, file) => (imports(file, /unleash/i) ? key : null),
  },
]);

// ---------------------------------------------------------------- Firebase Remote Config

const RC_GETTERS = ["getValue", "getBoolean", "getString", "getNumber", "getLong", "getDouble", "get_value"];

export const firebaseRemoteConfigDetector = patternDetector("firebase-remote-config", "Firebase Remote Config", "all", [
  {
    // Modular SDK: getBoolean(remoteConfig, "key")
    name: "modular",
    source: callPrefix(RC_GETTERS) + String.raw`[\w$.]*[Rr]emote_?[Cc]onfig[\w$]*\s*,\s*` + Q + String.raw`\s*\)`,
    confidence: 0.95,
  },
  {
    // Namespaced / Android: remoteConfig.getBoolean("key"), mFirebaseRemoteConfig.getString("key")
    name: "namespaced",
    source: callPrefix(RC_GETTERS, String.raw`(?<![\w$])[\w$]*[Rr]emote_?[Cc]onfig[\w$]*(?:\(\))?`) + Q + String.raw`\s*\)`,
    confidence: 0.95,
    dynamic: callPrefix(RC_GETTERS, String.raw`(?<![\w$])[\w$]*[Rr]emote_?[Cc]onfig[\w$]*(?:\(\))?`) + DYNAMIC,
  },
  {
    // Admin SDK templates: template.parameters["key"]
    name: "template-parameter",
    source: String.raw`(?<![\w$])[\w$]*template[\w$]*\s*\.\s*parameters\s*\[\s*` + Q + String.raw`\s*\]`,
    confidence: 0.75,
    accept: (key, file) => (imports(file, /remote_?config/i) ? key : null),
  },
]);

// ---------------------------------------------------------------- ConfigCat

const CC_METHODS = [
  "getValue", "getValueAsync", "getValueDetails", "getValueDetailsAsync", "get_value", "get_value_details",
  "GetValue", "GetBoolValue", "GetStringValue", "GetIntValue", "GetFloatValue",
];

export const configCatDetector = patternDetector("configcat", "ConfigCat", "all", [
  {
    // configCatClient.getValueAsync("key", false); Java: client.getValue(Boolean.class, "key", false)
    name: "client",
    source:
      callPrefix(CC_METHODS, String.raw`(?<![\w$])[\w$]*[Cc]onfig_?[Cc]at[\w$]*`) +
      String.raw`(?:[\w.]+\.class\s*,\s*)?` + Q + String.raw`\s*[,)]`,
    confidence: 0.95,
  },
  {
    name: "client-in-configcat-file",
    source:
      callPrefix(["getValueAsync", "getValueDetailsAsync", "get_value", "GetBoolValue", "GetStringValue", "getValue"], String.raw`(?<![\w$])(?:client|Client)`) +
      String.raw`(?:[\w.]+\.class\s*,\s*)?` + Q + String.raw`\s*,`,
    confidence: 0.85,
    accept: (key, file) => (imports(file, /config_?cat/i) ? key : null),
  },
]);

// ---------------------------------------------------------------- Split

const SPLIT_SINGLE = ["getTreatment", "getTreatmentWithConfig", "get_treatment", "get_treatment_with_config", "Treatment", "TreatmentWithConfig"];
const SPLIT_MULTI = ["getTreatments", "getTreatmentsWithConfig", "get_treatments", "get_treatments_with_config", "Treatments"];
const splitFile = (file: PreparedFile) => imports(file, /splitio|splitsoftware|split-sdk|split_sdk/i);

export const splitDetector = patternDetector("split", "Split", "all", [
  {
    // getTreatment("feature") or getTreatment(userKey, "feature"[, attrs])
    name: "treatment",
    source: callPrefix(SPLIT_SINGLE, String.raw`(?<![\w$])[\w$]+`) + String.raw`(?:[^,()\n]+,\s*)?` + Q + String.raw`\s*[,)]`,
    confidence: 0.9,
    accept: (key, file, match) => (/\.\s*Treatment/.test(match[0]) && !splitFile(file) ? null : key),
  },
  {
    // getTreatments(["a", "b"]) / Java Arrays.asList / List.of / Go []string{...}
    name: "treatments",
    source:
      callPrefix(SPLIT_MULTI, String.raw`(?<![\w$])[\w$]+`) +
      String.raw`(?:[^,()\n\[{]+,\s*)?(?:\[|Arrays\.asList\(|List\.of\(|\[\]string\{)(?<keys>[^\])}]*)`,
    confidence: 0.9,
  },
]);
