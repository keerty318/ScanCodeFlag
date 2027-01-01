# Feature-flag detection engine

Deterministic static analysis that finds feature-flag references in source code. No AI is used
for detection. Every result names the detector and pattern that produced it, plus a confidence.

```
RepositorySource ──► DetectionEngine ──► LanguageAdapter.prepare(file)
 (local dir,            │                 lex: blank comments, record strings,
  Git provider,         │                 find functions/classes
  in-memory)            ├──► FeatureFlagDetector[] (patterns over comment-free code)
                        ├──► de-duplicate (provider beats generic), enrich (scope,
                        │    conditional behavior, snippet, confidence)
                        └──► ScanReport { detections, flags, unresolved, stats }
```

Code: `domain/detection/`. CLI: `scripts/scan-cli.mts`. Local checkout source:
`lib/detection/local-directory-source.ts`.

## Languages

| Language   | Extensions           | Comments / strings                         | Scopes                                                                 |
| ---------- | -------------------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| TypeScript | `.ts .tsx .mts .cts` | `//`, `/* */`; `' " \``                    | classes, functions, arrow functions, methods                           |
| JavaScript | `.js .jsx .mjs .cjs` | same                                       | same                                                                   |
| Python     | `.py`                | `#`; `' " ''' """` with r/b/f/u prefixes   | `def`/`class` by indentation                                           |
| Java       | `.java`              | `//`, `/* */`; `"`, `"""` text blocks, `'` | classes/interfaces/enums/records, methods                              |
| Go         | `.go`                | `//`, `/* */`; `"`, raw `` ` ``, `'`       | `func`, methods (receiver type reported as the class), `type … struct` |

Skipped: other extensions, `*.d.ts`, `*.min.js`, and `node_modules`, `vendor`, `dist`, `build`,
`.git`, `.next` and `coverage` (plus any `excludeGlobs`). Files over 1 MB, and binary or unreadable
files, are skipped and counted in the scan warning `UNREADABLE_FILES`.

**How code is analysed:** a comment- and string-aware lexer per language, plus anchored patterns
on the comment-free code. There is no full AST parser for detection, so malformed code never makes
a scan fail; at worst a reference is missed. (Automatic cleanup is separate: it parses JS/TS with
the TypeScript compiler, see `patches.md`.) Repository code is never executed, imported or
installed.

## Detectors

| Detector                       | Recognises                                                                                                                                                                                                                                | Confidence                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `LaunchDarklyDetector`         | `boolVariation`/`stringVariation`/… (all SDK casings), `client.variation(…)`, `ldclient.get().variation(…)`, `ldFlags.x`                                                                                                                  | 0.95 (0.8 property)          |
| `UnleashDetector`              | `unleash.isEnabled/getVariant(…)` (all casings); `client.isEnabled(…)` and React `useFlag/useVariant` only in files that import Unleash                                                                                                   | 0.95 / 0.85–0.9              |
| `FirebaseRemoteConfigDetector` | `getBoolean(remoteConfig, "k")`, `remoteConfig.getValue("k")`, `mFirebaseRemoteConfig.getBoolean("k")`, Admin `template.parameters["k"]`                                                                                                  | 0.95 (0.75 template)         |
| `ConfigCatDetector`            | `configCatClient.getValueAsync/getValue/get_value/GetBoolValue(…)` (incl. Java `Boolean.class` form); generic `client` only with a ConfigCat import                                                                                       | 0.95 / 0.85                  |
| `SplitDetector`                | `getTreatment("k")`, `getTreatment(user, "k")`, `getTreatments([...])`, Java `Arrays.asList`/`List.of`, Go `Treatment` (Go only with a Split import)                                                                                      | 0.9                          |
| `EnvironmentVariableDetector`  | `process.env.X`, `import.meta.env.X`, `os.getenv/os.environ`, `System.getenv`, `os.Getenv/LookupEnv`, **only** for flag-like names (`FEATURE`, `FF`, `FLAG`, `ENABLE(D)`, `DISABLE(D)`, `TOGGLE` tokens)                                  | 0.8                          |
| `GenericRegexDetector`         | `isFeatureEnabled`/`is_feature_enabled`/`IsFeatureEnabled`, `hasFeature`, `useFlag`, `getFeatureFlag`, … ; `featureFlags["k"]`, `flags.get("k")`, `featureFlags.isEnabled("k")`; bare `isEnabled("k")`; `flags.flag_name` property access | 0.85 / 0.75–0.8 / 0.7 / 0.55 |
| `BooleanConfigurationDetector` | `enableX: true`, `"feature_x": false`, `ENABLE_X = True`, `boolean FEATURE_X = true`, Go `EnableX = true`; module/class level only, flag-like names only                                                                                  | 0.6                          |
| `CustomPatternDetector`        | organization helpers (`settings.scanning.sdkFunctionNames`) and custom regexes with a `(?<key>…)` group                                                                                                                                   | 0.9 (configurable)           |

Confidence adjustments: +0.03 when used in a condition; ×0.85 in test files (tests mirror
production references).

## Output per detection

`flagKey`, `sourceFile`, `lineNumber` and `column` (1-based, of the key), `codeSnippet` (trimmed line),
`language`, `detectionMethod` (`detector:pattern`), `surroundingFunction`, `surroundingClass`,
`conditionalBehavior` (`kind`: if, else-if, ternary, logical, switch, loop, return, assignment,
argument or none; plus `negated` and `hasElse`), `references` (total for that key in the scan),
and `confidence`.

The report also contains:

- `flags`: per key, the reference count, files, languages, methods and max confidence.
- `unresolved`: flag-API calls whose key isn't a literal (variables, `${}` templates, `"a" + b`).
  These are reported, not guessed.
- `stats`: files scanned and skipped, bytes, and duration.

## Declarations in configuration files

`domain/detection/config-files.ts`. A **declaration** says where a flag is defined; a
**reference** is where code reads it. They are stored separately (`flagStates.declarations[]`
vs `references[]`) and declarations never count as references. Files are parsed as data
(`JSON.parse` or line readers), never evaluated.

| Format                                | What is read                                                                                                                                                                                                                                 | Provider recorded        |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| JSON                                  | boolean children of a flag container (`features`, `featureFlags`, `flags`, `toggles`, `switches`, …) at any depth; `{ "x": { "enabled": true } }` forms; top-level booleans only in flag-named files (`flags.json`, `feature-flags.json`, …) | `config`                 |
| JSON: Firebase Remote Config template | `parameters` / `parameterGroups` with boolean defaults or `valueType: BOOLEAN`                                                                                                                                                               | `firebase-remote-config` |
| JSON: Unleash export                  | `features: [{ name, enabled }]`                                                                                                                                                                                                              | `unleash`                |
| JSON: LaunchDarkly file data source   | `flags: { key: { on, variations } }`, `flagValues`                                                                                                                                                                                           | `launchdarkly`           |
| YAML (subset)                         | block mappings under a flag container (`features:` → `key: true`, or `key:` → `enabled: false`); comments                                                                                                                                    | `config`                 |
| `.env`, `.env.*`                      | `NAME=bool` where NAME is flag-like (same rule as `process.env` detection)                                                                                                                                                                   | `env`                    |
| `.properties`                         | `a.b=bool` with a `feature`/`flag`/`toggle` segment                                                                                                                                                                                          | `config`                 |

Each declaration has file, line, format, provider, the literal boolean default (or `null`) and the
masked line. Malformed files are skipped with the warning `MALFORMED_CONFIG`. Lockfiles and tool
configs (`package-lock.json`, `tsconfig*.json`, `.eslintrc*`, `firebase.json`, …) are ignored.
Ordinary settings (`debug: true`, `port`, `API_URL`) are not flags and are never reported.

A flag that is declared but never referenced is still recorded as a flag (`referenceCount: 0`).
Without usage data its health is `unknown`, not "unused".

## Relationships between flags

Different flags read in the **same conditional statement** (`if (a && b)`, `a ? … : …` with `b`)
are recorded both ways as `same_condition`, with file and line (`flagStates.related[]`).
Not detected: nesting (a flag inside another flag's block), flags combined through variables,
and relationships across files.

## Flag SDKs in dependency manifests

Read at the scanned commit (up to 20 manifests, 512 KB each) and stored on the scan
(`scans.sdkDependencies[]`): `package.json`, `requirements*.txt`, `pyproject.toml`, `go.mod`,
`pom.xml` (groupId + artifactId), `build.gradle(.kts)`. Recognised SDKs: LaunchDarkly, Unleash,
Firebase Remote Config (`@firebase/remote-config` only; the umbrella `firebase` package isn't
treated as evidence), ConfigCat, Split, OpenFeature, Flagsmith and GrowthBook. OpenFeature,
Flagsmith and GrowthBook are recognised in manifests only; there are no code detectors for them.

## What a scan stores per flag

`organizations/{org}/scans/{scanId}`: repository, branch, the pinned `commitSha`, progress,
warnings, errors and `sdkDependencies`. `…/flagStates/{flagId}`: `references[]` (location,
language, method, condition kind, negation, `inTest`, masked snippet), `declarations[]` and
`related[]`. The flag page shows this as **Scan evidence**. A provider is named only when a
provider-specific detector or a provider-format declaration established it; generic patterns
show "Unknown".

## False-positive defences

- Comments are blanked before matching. Matches whose API call sits inside a string literal
  (including docstrings, template strings and Go raw strings) are discarded.
- A quoted key must be exactly one string literal, so `"a" + b` and nested quotes are rejected.
  Keys must match `[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}`.
- Calls are anchored, so `myIsFeatureEnabled(` and `obj.flagsx` don't match. Collection methods
  (`flags.length`, `flags.map`) and assignments (`flags.x = 1`) aren't flags.
- Generic receivers (`client.isEnabled`, Go `Treatment`, `useFlag`) count as provider-specific
  only when the file **imports** that SDK. A vendor name in a comment or string doesn't count.
- Environment variables and booleans must have flag-like names. `DATABASE_URL`, `debug` and
  `visible` are ignored, as are local variables inside functions.
- **ReDoS:** detector patterns avoid nested quantifiers. Custom regexes are validated (length
  ≤ 300, must compile, must capture `key`, nested quantifiers rejected). A performance test scans
  a 5,000-line file within a time budget.

## Known limitations

Pattern-based, not a full parser:

- JS regex literals containing quotes can confuse the lexer.
- Flags passed through variables are reported as unresolved, not traced.
- Python decorators and Java annotations need a custom pattern.
- Scope detection is heuristic for unusual declaration styles.
- Code languages: TypeScript, JavaScript, Python, Java and Go only. Kotlin, Ruby, C#, PHP and Swift
  appear in the default include globs, but no adapter exists, so those files are not analysed.
- YAML is read line by line: flow mappings (`{a: true}`), anchors and multi-document files aren't
  understood. TOML isn't read for flags.
- Flags declared in code (for example Remote Config `setDefaults({...})`) are seen as references,
  not declarations.
- `BooleanConfigurationDetector` reports module-level booleans with flag-like names (for example
  `isEnabled = true`) at confidence 0.6. That is deliberate (hard-coded toggles), but it can
  include non-flags.

## Using it

**Service** (server-side scans in later phases):

```ts
const engine = engineFromSettings(settings.scanning); // org globs + SDK helpers
const report = await engine.scanRepository(
  new ProviderRepositorySource(provider, connection, repo, branch),
);
```

**CLI:**

```bash
npm run scan -- ./path/to/repo
npm run scan -- ./repo --json --min-confidence=0.7
npm run scan -- ./repo --function=checkToggle --pattern='annotation=@FeatureToggle\("(?<key>[\w.-]+)"\)'
```

Exit codes: 0 on success, 2 on a usage error (bad option, missing directory, invalid custom pattern).
