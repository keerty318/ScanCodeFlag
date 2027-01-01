// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  BooleanConfigurationDetector,
  ConfigCatDetector,
  DetectionEngine,
  EnvironmentVariableDetector,
  FirebaseRemoteConfigDetector,
  GenericRegexDetector,
  LaunchDarklyDetector,
  SplitDetector,
  UnleashDetector,
  type FeatureFlagDetector,
} from "@/domain/detection";

/** Runs a single detector through the engine (so masking and dedupe apply). */
function detect(detector: FeatureFlagDetector, path: string, source: string): string[] {
  return new DetectionEngine({ detectors: [detector] })
    .scanFile(path, source)
    .detections.map((d) => d.flagKey);
}

type Case = [path: string, source: string, expected: string[]];

const CASES: [string, FeatureFlagDetector, Case[]][] = [
  [
    "GenericRegexDetector",
    new GenericRegexDetector(),
    [
      ["a.ts", "isFeatureEnabled(\"a\"); hasFeature('b'); useFeatureFlag(`c`);", ["a", "b", "c"]],
      [
        "a.ts",
        'featureFlags["idx"]; flags.get("got"); flags.dotted_name; flags?.optional;',
        ["idx", "got", "dotted_name", "optional"],
      ],
      [
        "a.py",
        'is_feature_enabled("py") or feature_flags["py-idx"] or flags.get("py-get")',
        ["py", "py-idx", "py-get"],
      ],
      [
        "A.java",
        'FeatureFlags.isFeatureEnabled("java"); featureFlags.isEnabled("java-2");',
        ["java", "java-2"],
      ],
      ["a.go", 'IsFeatureEnabled("go"); GetFeatureFlag("go-2")', ["go", "go-2"]],
      [
        "a.ts",
        "flags.length; flags.map(x); flags.forEach(f); flags.size; flags.isEnabled; flags.x = 1;",
        [],
      ],
      ["a.ts", 'myIsFeatureEnabled("x"); obj.flagsx.y; notflags["z"];', []],
    ],
  ],
  [
    "LaunchDarklyDetector",
    new LaunchDarklyDetector(),
    [
      [
        "a.ts",
        'ldClient.variation("ld-1", ctx, false); client.boolVariation("ld-2", ctx, false);',
        ["ld-1", "ld-2"],
      ],
      ["a.py", 'ldclient.get().variation("ld-py", ctx, False)', ["ld-py"]],
      ["A.java", 'ldClient.stringVariationDetail("ld-java", ctx, "x");', ["ld-java"]],
      ["a.go", 'client.BoolVariation("ld-go", ctx, false)', ["ld-go"]],
      ["a.ts", 'colors.variation("not-ld"); variation("bare")', []],
    ],
  ],
  [
    "UnleashDetector",
    new UnleashDetector(),
    [
      ["a.ts", 'unleash.isEnabled("u-1"); unleashClient.getVariant("u-2");', ["u-1", "u-2"]],
      ["a.py", 'from UnleashClient import UnleashClient\nclient.is_enabled("u-py")', ["u-py"]],
      ["a.go", 'unleash.IsEnabled("u-go")', ["u-go"]],
      [
        "a.tsx",
        'import { useFlag } from "@unleash/proxy-client-react";\nuseFlag("u-react")',
        ["u-react"],
      ],
      ["a.ts", 'client.isEnabled("no-unleash-import"); useFlag("no-import")', []],
    ],
  ],
  [
    "FirebaseRemoteConfigDetector",
    new FirebaseRemoteConfigDetector(),
    [
      [
        "a.ts",
        'getBoolean(remoteConfig, "rc-1"); getValue(this.remoteConfig, "rc-2");',
        ["rc-1", "rc-2"],
      ],
      ["A.java", 'mFirebaseRemoteConfig.getBoolean("rc-java");', ["rc-java"]],
      ["a.py", 'from firebase_admin import remote_config\ntemplate.parameters["rc-py"]', ["rc-py"]],
      [
        "a.py",
        '# remote config is only mentioned in a comment\ntemplate.parameters["no-import"]',
        [],
      ],
      ["a.ts", 'getBoolean(settings, "no"); config.getValue("no-2");', []],
    ],
  ],
  [
    "ConfigCatDetector",
    new ConfigCatDetector(),
    [
      ["a.ts", 'await configCatClient.getValueAsync("cc-1", false);', ["cc-1"]],
      ["A.java", 'configCatClient.getValue(Boolean.class, "cc-java", false);', ["cc-java"]],
      ["a.py", 'import configcatclient\nclient.get_value("cc-py", False)', ["cc-py"]],
      [
        "a.go",
        'import "github.com/configcat/go-sdk/v9"\nclient.GetBoolValue("cc-go", false, user)',
        ["cc-go"],
      ],
      ["a.ts", 'client.getValueAsync("no-configcat", false);', []],
    ],
  ],
  [
    "SplitDetector",
    new SplitDetector(),
    [
      [
        "a.ts",
        'client.getTreatment("s-1"); client.getTreatment(userKey, "s-2", attrs);',
        ["s-1", "s-2"],
      ],
      ["a.py", 'client.get_treatment("user", "s-py")', ["s-py"]],
      ["A.java", 'client.getTreatments("user", Arrays.asList("s-j1", "s-j2"));', ["s-j1", "s-j2"]],
      [
        "a.go",
        'import "github.com/splitio/go-client/v6/splitio/client"\nclient.Treatment("user", "s-go", nil)',
        ["s-go"],
      ],
      ["a.go", 'medical.Treatment("user", "not-split", nil)', []],
    ],
  ],
  [
    "EnvironmentVariableDetector",
    new EnvironmentVariableDetector(),
    [
      [
        "a.ts",
        "process.env.FEATURE_X; process.env['ENABLE_Y']; import.meta.env.VITE_FF_Z;",
        ["FEATURE_X", "ENABLE_Y", "VITE_FF_Z"],
      ],
      ["a.py", 'os.getenv("FLAG_PY"); os.environ["DISABLE_PY"]', ["FLAG_PY", "DISABLE_PY"]],
      ["A.java", 'System.getenv("TOGGLE_JAVA");', ["TOGGLE_JAVA"]],
      ["a.go", 'os.LookupEnv("NEW_UI_ENABLED")', ["NEW_UI_ENABLED"]],
      ["a.ts", "process.env.DATABASE_URL; process.env.FEATURED_POST_ID; process.env.NODE_ENV;", []],
    ],
  ],
  [
    "BooleanConfigurationDetector",
    new BooleanConfigurationDetector(),
    [
      [
        "a.ts",
        'export const config = { enableSearch: true, "feature_beta": false, newUiEnabled: true };',
        ["enableSearch", "feature_beta", "newUiEnabled"],
      ],
      [
        "a.py",
        "ENABLE_AUDIT = False\nclass C:\n    feature_x: bool = True",
        ["ENABLE_AUDIT", "feature_x"],
      ],
      [
        "A.java",
        "class C { private static final Boolean FEATURE_SYNC = Boolean.TRUE; }",
        ["FEATURE_SYNC"],
      ],
      ["a.go", "var (\n\tEnableCache = true\n)", ["EnableCache"]],
      [
        "a.ts",
        "const o = { debug: true, visible: false, enabled: true, loading: false };\nfunction f() { const enableX = true; }",
        [],
      ],
    ],
  ],
];

describe.each(CASES)("%s", (_name, detector, cases) => {
  it.each(cases)("%s: %s", (path, source, expected) => {
    expect(detect(detector, path, source)).toEqual(expected);
  });
});

describe("conditional behavior", () => {
  const engine = new DetectionEngine();
  const behavior = (path: string, source: string) =>
    engine.scanFile(path, source).detections[0]!.conditionalBehavior;

  it.each([
    ["a.ts", 'if (isFeatureEnabled("a")) { x(); }', { kind: "if", negated: false, hasElse: false }],
    [
      "a.ts",
      'if (!isFeatureEnabled("a")) { x(); } else { y(); }',
      { kind: "if", negated: true, hasElse: true },
    ],
    [
      "a.ts",
      '} else if (isFeatureEnabled("a")) {',
      { kind: "else-if", negated: false, hasElse: false },
    ],
    [
      "a.ts",
      'const v = isFeatureEnabled("a") ? one : two;',
      { kind: "ternary", negated: false, hasElse: false },
    ],
    ["a.ts", 'return isFeatureEnabled("a");', { kind: "return", negated: false, hasElse: false }],
    ["a.ts", 'track(isFeatureEnabled("a"));', { kind: "argument", negated: false, hasElse: false }],
    [
      "a.ts",
      'while (isFeatureEnabled("a")) { tick(); }',
      { kind: "loop", negated: false, hasElse: false },
    ],
    ["a.ts", 'switch (getFlag("a")) {', { kind: "switch", negated: false, hasElse: false }],
    [
      "a.ts",
      'const on = isFeatureEnabled("a");',
      { kind: "assignment", negated: false, hasElse: false },
    ],
    [
      "a.py",
      'if not is_feature_enabled("a"):\n    x()\nelse:\n    y()',
      { kind: "if", negated: true, hasElse: true },
    ],
    [
      "a.py",
      'value = 1 if is_feature_enabled("a") else 2',
      { kind: "ternary", negated: false, hasElse: false },
    ],
    [
      "a.go",
      'if IsFeatureEnabled("a") {\n\tx()\n} else {\n\ty()\n}',
      { kind: "if", negated: false, hasElse: true },
    ],
    [
      "a.ts",
      'const ok =\n  isFeatureEnabled("a") &&\n  ready;',
      { kind: "logical", negated: false, hasElse: false },
    ],
  ])("%s: %s", (path, source, expected) => {
    expect(behavior(path, source)).toEqual(expected);
  });
});
