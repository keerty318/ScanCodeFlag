import { FLAG_ENV_NAME } from "@/domain/detection/detectors/config";
import { redactSecrets } from "@/domain/security/redact";

/**
 * Flag declarations in configuration files, and flag SDKs in dependency
 * manifests. Files are parsed as data (JSON.parse or line-based readers),
 * never evaluated. Only keys that look like feature flags are reported:
 * children of a flag container (`features`, `flags`, `toggles`, ...), known
 * provider export formats, and flag-named environment variables with boolean
 * values. Ordinary settings are not flags and are never reported.
 *
 * Supported:
 *   JSON        generic flag containers; Firebase Remote Config templates
 *               (boolean parameters); Unleash feature exports; LaunchDarkly
 *               file data sources (`flags`, `flagValues`)
 *   YAML        a line-based subset: block mappings (`key: value`), comments.
 *               Flow mappings, anchors and multi-document files aren't parsed.
 *   .env        `NAME=value` with a flag-like NAME (same rule as process.env detection)
 *   .properties `a.b.c=value` with a feature/flag/toggle segment
 */

export type DeclarationFormat = "json" | "yaml" | "env" | "properties";

export interface FlagDeclaration {
  flagKey: string;
  sourceFile: string;
  /** 1-based line of the key. */
  lineNumber: number;
  format: DeclarationFormat;
  /** Who reads it: firebase-remote-config, unleash, launchdarkly, env or config (generic). */
  provider: string;
  /** Declared default / on-state, when it's a literal boolean. */
  defaultValue: boolean | null;
  /** The declaring line, credentials masked. */
  codeSnippet: string;
}

export interface SdkDependency {
  provider: string;
  packageName: string;
  version: string | null;
  manifest: string;
}

export interface ConfigScanResult {
  declarations: FlagDeclaration[];
  /** The file looked like configuration but couldn't be parsed. */
  malformed: boolean;
}

const MAX_SNIPPET = 300;
const MAX_DEPTH = 8;
const CONTAINER =
  /^(features?|feature[_-]?flags?|featureflags|flags|toggles|feature[_-]?toggles|switches)$/i;
const FLAG_FILE = /(^|[/._-])(features?|flags?|feature[_-]?flags?|toggles?)([._-]|$)/i;

/** Lockfiles and tool configs never hold application flags. */
const IGNORED =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|composer\.(json|lock)|pnpm-lock\.yaml|tsconfig[\w.-]*\.json|jsconfig\.json|\.eslintrc[\w.]*|\.prettierrc[\w.]*|renovate\.json|firebase\.json|firestore\.indexes\.json|\.firebaserc|\.vscode\/[^/]+\.json)$/i;

const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;

export function configFormatFor(path: string): DeclarationFormat | null {
  const p = path.replace(/\\/g, "/");
  if (IGNORED.test(p)) return null;
  if (ENV_FILE.test(p)) return "env";
  if (/\.json$/i.test(p)) return "json";
  if (/\.ya?ml$/i.test(p)) return "yaml";
  if (/\.properties$/i.test(p)) return "properties";
  return null;
}

function parseBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const v = value
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (["true", "on", "yes", "1", "enabled"].includes(v)) return true;
  if (["false", "off", "no", "0", "disabled"].includes(v)) return false;
  return null;
}

function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") starts.push(i + 1);
  return starts;
}

class Lines {
  private readonly starts: number[];
  constructor(private readonly content: string) {
    this.starts = lineStarts(content);
  }
  lineOf(index: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
  text(line: number): string {
    const start = this.starts[line - 1] ?? 0;
    const end = this.starts[line] ?? this.content.length;
    return this.content.slice(start, end).trim();
  }
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Offset of `"key":` at or after `from` in JSON text (-1 when not found). */
function jsonKeyIndex(content: string, key: string, from: number): number {
  const re = new RegExp(`"${escapeRegex(JSON.stringify(key).slice(1, -1))}"\\s*:`, "g");
  re.lastIndex = from;
  return re.exec(content)?.index ?? -1;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObject = (v: Json | undefined): v is { [k: string]: Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `true`, `{ enabled: true }`, `{ on: true }`, `{ value: true }`, `{ defaultValue: true }` → boolean. */
function flagValue(v: Json | undefined): boolean | null | undefined {
  const direct = parseBoolean(v);
  if (direct !== null) return direct;
  if (isObject(v)) {
    for (const k of ["enabled", "on", "value", "defaultValue", "default"]) {
      if (k in v) {
        const b = parseBoolean(v[k]);
        if (b !== null) return b;
      }
    }
  }
  return undefined;
}

function scanJson(path: string, content: string): ConfigScanResult {
  let root: Json;
  try {
    root = JSON.parse(content) as Json;
  } catch {
    return { declarations: [], malformed: true };
  }
  const lines = new Lines(content);
  const out: FlagDeclaration[] = [];
  const declare = (flagKey: string, at: number, provider: string, defaultValue: boolean | null) => {
    if (!flagKey.trim() || flagKey.length > 200) return;
    const lineNumber = at >= 0 ? lines.lineOf(at) : 1;
    out.push({
      flagKey,
      sourceFile: path,
      lineNumber,
      format: "json",
      provider,
      defaultValue,
      codeSnippet: redactSecrets(lines.text(lineNumber), { preserve: [flagKey] }).slice(
        0,
        MAX_SNIPPET,
      ),
    });
  };
  if (!isObject(root)) return { declarations: out, malformed: false };

  // Firebase Remote Config template: { parameters: { key: { defaultValue: { value } } }, parameterGroups, conditions }
  if (
    isObject(root.parameters) &&
    ("conditions" in root ||
      "version" in root ||
      "parameterGroups" in root ||
      /remote[-_]?config/i.test(path))
  ) {
    const groups = [
      root.parameters,
      ...(isObject(root.parameterGroups)
        ? Object.values(root.parameterGroups).map((g) =>
            isObject(g) && isObject(g.parameters) ? g.parameters : {},
          )
        : []),
    ];
    for (const params of groups) {
      if (!isObject(params)) continue;
      for (const [key, p] of Object.entries(params)) {
        const value =
          isObject(p) && isObject(p.defaultValue) ? parseBoolean(p.defaultValue.value) : null;
        const typed = isObject(p) && p.valueType === "BOOLEAN";
        if (value !== null || typed)
          declare(key, jsonKeyIndex(content, key, 0), "firebase-remote-config", value);
      }
    }
    return { declarations: out, malformed: false };
  }

  // Unleash export: { features: [{ name, enabled, ... }] }
  if (
    Array.isArray(root.features) &&
    root.features.some((f) => isObject(f) && typeof f.name === "string")
  ) {
    let from = 0;
    for (const f of root.features) {
      if (!isObject(f) || typeof f.name !== "string") continue;
      const at = content.indexOf(JSON.stringify(f.name), from);
      if (at >= 0) from = at + 1;
      declare(f.name, at, "unleash", parseBoolean(f.enabled));
    }
    return { declarations: out, malformed: false };
  }

  // LaunchDarkly file data source: { flags: { key: { on, variations } }, flagValues: { key: value } }
  const ldFlags =
    isObject(root.flags) &&
    Object.values(root.flags).some(
      (f) =>
        isObject(f) &&
        ("variations" in f || "on" in f) &&
        ("key" in f || "fallthrough" in f || "variations" in f),
    );
  if (ldFlags || isObject(root.flagValues)) {
    const flags = ldFlags && isObject(root.flags) ? root.flags : {};
    for (const [key, f] of Object.entries(flags))
      declare(
        key,
        jsonKeyIndex(content, key, content.indexOf('"flags"')),
        "launchdarkly",
        isObject(f) ? parseBoolean(f.on) : null,
      );
    if (isObject(root.flagValues)) {
      for (const [key, v] of Object.entries(root.flagValues)) {
        if (key in flags) continue;
        declare(
          key,
          jsonKeyIndex(content, key, content.indexOf('"flagValues"')),
          "launchdarkly",
          parseBoolean(v),
        );
      }
    }
    return { declarations: out, malformed: false };
  }

  // Generic: boolean children of flag containers, at any depth; top-level booleans in a flags-named file.
  const walk = (node: { [k: string]: Json }, from: number, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const [key, value] of Object.entries(node)) {
      const at = jsonKeyIndex(content, key, from);
      if (CONTAINER.test(key) && isObject(value)) {
        for (const [child, v] of Object.entries(value)) {
          const b = flagValue(v);
          if (b !== undefined)
            declare(child, jsonKeyIndex(content, child, Math.max(at, 0)), "config", b);
        }
      } else if (isObject(value)) {
        walk(value, Math.max(at, 0), depth + 1);
      }
    }
  };
  walk(root, 0, 0);
  if (!out.length && FLAG_FILE.test(path.split("/").pop() ?? "")) {
    for (const [key, value] of Object.entries(root)) {
      const b = flagValue(value);
      if (b !== undefined) declare(key, jsonKeyIndex(content, key, 0), "config", b);
    }
  }
  return { declarations: out, malformed: false };
}

const YAML_LINE = /^(\s*)(?:-\s+)?(["']?)([^"'#:\s][^"'#:]*?)\2\s*:(?:\s+(.*?))?\s*$/;

function scanYaml(path: string, content: string): ConfigScanResult {
  const out: FlagDeclaration[] = [];
  const stack: { indent: number; key: string; line: number }[] = [];
  const flagsFile = FLAG_FILE.test(path.split("/").pop() ?? "");
  const rows = content.split(/\r?\n/);
  const declare = (flagKey: string, lineNumber: number, defaultValue: boolean | null) =>
    out.push({
      flagKey,
      sourceFile: path,
      lineNumber,
      format: "yaml",
      provider: "config",
      defaultValue,
      codeSnippet: redactSecrets(rows[lineNumber - 1]!.trim(), { preserve: [flagKey] }).slice(
        0,
        MAX_SNIPPET,
      ),
    });

  rows.forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#") || line.trim() === "---") return;
    const m = YAML_LINE.exec(line);
    if (!m) return;
    const indent = m[1]!.length;
    const key = m[3]!.trim();
    const value = (m[4] ?? "").trim();
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    const grandparent = stack[stack.length - 2];
    const b = value ? parseBoolean(value) : null;

    if (b !== null) {
      if (parent && CONTAINER.test(parent.key)) declare(key, i + 1, b);
      // features: { new_checkout: { enabled: true } }
      else if (
        parent &&
        grandparent &&
        CONTAINER.test(grandparent.key) &&
        /^(enabled|on|value|default(Value)?)$/.test(key)
      )
        declare(parent.key, parent.line, b);
      else if (!parent && flagsFile) declare(key, i + 1, b);
    }
    if (!value) stack.push({ indent, key, line: i + 1 });
  });
  // A container entry declared via `enabled:` may also appear as a bare parent; keep one per key.
  return { declarations: dedupe(out), malformed: false };
}

function scanKeyValue(
  path: string,
  content: string,
  format: "env" | "properties",
): ConfigScanResult {
  const out: FlagDeclaration[] = [];
  content.split(/\r?\n/).forEach((raw, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[=:]\s*(.*?)\s*$/.exec(raw);
    if (!m || raw.trim().startsWith("#") || raw.trim().startsWith("!")) return;
    const key = m[1]!;
    const value = parseBoolean(m[2]!.replace(/\s+#.*$/, ""));
    const looksLikeFlag =
      format === "env"
        ? FLAG_ENV_NAME.test(key)
        : /(^|[.-])(features?|flags?|toggles?)([.-]|$)/i.test(key);
    if (!looksLikeFlag || value === null) return;
    out.push({
      flagKey: key,
      sourceFile: path,
      lineNumber: i + 1,
      format,
      provider: format === "env" ? "env" : "config",
      defaultValue: value,
      codeSnippet: redactSecrets(raw.trim(), { preserve: [key] }).slice(0, MAX_SNIPPET),
    });
  });
  return { declarations: out, malformed: false };
}

function dedupe(declarations: FlagDeclaration[]): FlagDeclaration[] {
  const seen = new Map<string, FlagDeclaration>();
  for (const d of declarations) {
    const id = `${d.flagKey}\u0000${d.lineNumber}`;
    if (!seen.has(id)) seen.set(id, d);
  }
  return [...seen.values()];
}

export function scanConfigFile(path: string, content: string): ConfigScanResult {
  const format = configFormatFor(path);
  if (!format) return { declarations: [], malformed: false };
  const result =
    format === "json"
      ? scanJson(path, content)
      : format === "yaml"
        ? scanYaml(path, content)
        : scanKeyValue(path, content, format);
  return { ...result, declarations: dedupe(result.declarations) };
}

// ------------------------------------------------------------ SDK dependencies

/** Flag SDK package names per ecosystem → provider. Prefix entries end with "*". */
const SDK_PACKAGES: { provider: string; names: string[] }[] = [
  {
    provider: "launchdarkly",
    names: [
      "launchdarkly-node-server-sdk",
      "launchdarkly-js-client-sdk",
      "launchdarkly-react-client-sdk",
      "@launchdarkly/*",
      "launchdarkly-server-sdk",
      "github.com/launchdarkly/go-server-sdk*",
      "com.launchdarkly:*",
    ],
  },
  {
    provider: "unleash",
    names: [
      "unleash-client",
      "unleash-proxy-client",
      "@unleash/*",
      "UnleashClient",
      "github.com/Unleash/unleash-client-go*",
      "io.getunleash:*",
    ],
  },
  { provider: "firebase-remote-config", names: ["@firebase/remote-config"] },
  {
    provider: "configcat",
    names: [
      "configcat-node",
      "configcat-js",
      "configcat-js-ssr",
      "configcat-react",
      "@configcat/*",
      "configcat-client",
      "github.com/configcat/go-sdk*",
      "com.configcat:*",
    ],
  },
  {
    provider: "split",
    names: [
      "@splitsoftware/*",
      "splitio_client",
      "github.com/splitio/go-client*",
      "io.split.client:*",
    ],
  },
  {
    provider: "openfeature",
    names: [
      "@openfeature/*",
      "openfeature-sdk",
      "github.com/open-feature/go-sdk*",
      "dev.openfeature:*",
    ],
  },
  { provider: "flagsmith", names: ["flagsmith", "flagsmith-nodejs", "flagsmith-es"] },
  { provider: "growthbook", names: ["@growthbook/*", "growthbook"] },
];

function providerForPackage(name: string): string | null {
  for (const { provider, names } of SDK_PACKAGES) {
    for (const n of names) {
      if (
        n.endsWith("*")
          ? name.startsWith(n.slice(0, -1))
          : name === n || name.toLowerCase() === n.toLowerCase()
      )
        return provider;
    }
  }
  return null;
}

const MANIFEST =
  /(^|\/)(package\.json|requirements[\w.-]*\.txt|pyproject\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?)$/;

export function isDependencyManifest(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return MANIFEST.test(p) && !/(^|\/)(node_modules|vendor)\//.test(p);
}

export function scanDependencyManifest(path: string, content: string): SdkDependency[] {
  const file = path.replace(/\\/g, "/").split("/").pop()!;
  const found: SdkDependency[] = [];
  const add = (packageName: string, version: string | null) => {
    const provider = providerForPackage(packageName);
    if (provider)
      found.push({ provider, packageName, version: version?.slice(0, 50) ?? null, manifest: path });
  };

  if (file === "package.json") {
    try {
      const pkg = JSON.parse(content) as Record<string, unknown>;
      for (const section of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        const deps = pkg[section];
        if (deps && typeof deps === "object")
          for (const [n, v] of Object.entries(deps)) add(n, typeof v === "string" ? v : null);
      }
    } catch {
      /* malformed package.json: no dependencies reported */
    }
  } else if (file.startsWith("requirements")) {
    for (const line of content.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9_.-]+)\s*(?:\[[^\]]*\])?\s*(?:([=<>~!]=?)\s*([\w.*+-]+))?/.exec(
        line.replace(/#.*$/, ""),
      );
      if (m?.[1]) add(m[1], m[3] ?? null);
    }
  } else if (file === "pyproject.toml") {
    for (const m of content.matchAll(
      /["']([A-Za-z0-9_.-]+)\s*(?:\[[^\]]*\])?\s*(?:[=<>~!]=?\s*([\w.*+-]+))?[^"']*["']/g,
    ))
      add(m[1]!, m[2] ?? null);
    for (const m of content.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/gm))
      add(m[1]!, m[2]!);
  } else if (file === "go.mod") {
    for (const m of content.matchAll(
      /^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+(v[\w.+-]+)/gm,
    ))
      add(m[1]!, m[2]!);
  } else if (file === "pom.xml") {
    for (const m of content.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(m[1]!)?.[1];
      const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(m[1]!)?.[1];
      const version = /<version>\s*([^<\s]+)\s*<\/version>/.exec(m[1]!)?.[1] ?? null;
      if (group && artifact) add(`${group}:${artifact}`, version);
    }
  } else if (file.startsWith("build.gradle")) {
    for (const m of content.matchAll(/["']([\w.-]+):([\w.-]+):([\w.+-]+)["']/g))
      add(`${m[1]}:${m[2]}`, m[3]!);
  }
  const unique = new Map(found.map((d) => [`${d.provider}|${d.packageName}`, d]));
  return [...unique.values()];
}
