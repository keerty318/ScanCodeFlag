import { Q, patternDetector } from "@/domain/detection/detectors/base";
import { enclosingScopes } from "@/domain/detection/languages/adapters";
import type { PreparedFile } from "@/domain/detection/types";

// ---------------------------------------------------------------- environment variables

/** Env var names that look like flags: contain a FEATURE/FF/FLAG/ENABLE/DISABLE/TOGGLE token. */
export const FLAG_ENV_NAME =
  /^(?:[A-Z][A-Z0-9]*_)*(?:FEATURE|FEATURES|FF|FLAG|FLAGS|ENABLE|ENABLED|DISABLE|DISABLED|TOGGLE|TOGGLES)(?:_[A-Z0-9]+)*$/;

const envName = (name: string) => (FLAG_ENV_NAME.test(name) ? name : null);

export const environmentVariableDetector = patternDetector("env", "Environment variables", "all", [
  { name: "process-env", source: String.raw`\bprocess\.env\.(?<ident>[A-Z][A-Z0-9_]*)\b`, confidence: 0.8, accept: envName, languages: ["javascript", "typescript"] },
  { name: "process-env-index", source: String.raw`\bprocess\.env\[\s*` + Q + String.raw`\s*\]`, confidence: 0.8, accept: envName, languages: ["javascript", "typescript"] },
  { name: "import-meta-env", source: String.raw`\bimport\.meta\.env\.(?<ident>[A-Z][A-Z0-9_]*)\b`, confidence: 0.8, accept: envName, languages: ["javascript", "typescript"] },
  { name: "os-environ", source: String.raw`\bos\.(?:environ\.get|getenv)\(\s*` + Q + String.raw`\s*[,)]`, confidence: 0.8, accept: envName, languages: ["python"] },
  { name: "os-environ-index", source: String.raw`\bos\.environ\[\s*` + Q + String.raw`\s*\]`, confidence: 0.8, accept: envName, languages: ["python"] },
  { name: "system-getenv", source: String.raw`\bSystem\.getenv\(\s*` + Q + String.raw`\s*\)`, confidence: 0.8, accept: envName, languages: ["java"] },
  { name: "os-getenv", source: String.raw`\bos\.(?:Getenv|LookupEnv)\(\s*` + Q + String.raw`\s*\)`, confidence: 0.8, accept: envName, languages: ["go"] },
]);

// ---------------------------------------------------------------- boolean configuration

/**
 * Boolean settings named like flags: prefixed enable, disable, feature, flag,
 * toggle or ff; suffixed Enabled, _enabled or Disabled; or SCREAMING_CASE
 * equivalents. Generic names (debug, visible, loading) are deliberately excluded.
 */
export const FLAG_CONFIG_NAME =
  /^(?:(?:enable|disable|feature|flag|toggle|ff|Enable|Disable|Feature|Flag|Toggle)(?:[A-Z_]\w*)|(?:ENABLE|DISABLE|FEATURE|FLAG|TOGGLE|FF)_[A-Z0-9_]+|[A-Za-z]\w*(?:Enabled|Disabled)|[a-z]\w*_(?:enabled|disabled)|[A-Z][A-Z0-9_]*_(?:ENABLED|DISABLED))$/;

const configName = (name: string) => (FLAG_CONFIG_NAME.test(name) ? name : null);

/** Declarations count only at module/class level — locals inside functions are not configuration. */
const outsideFunctions = (name: string, file: PreparedFile, match: RegExpExecArray) =>
  enclosingScopes(file.scopes, match.index).fn === null ? configName(name) : null;

export const booleanConfigurationDetector = patternDetector("boolean-config", "Boolean configuration", "all", [
  {
    // Object/dict/struct literal keys: enableNewCheckout: true, "feature_x": false, EnableX: true
    name: "literal-key",
    source: String.raw`(?<![\w$.])(?<kq>["']?)(?<ident>[A-Za-z_][\w]*)\k<kq>\s*:\s*(?:true|false|True|False)\b(?!\s*[:=])`,
    confidence: 0.6,
    accept: configName,
  },
  {
    // JS/TS consts, Python/Go assignments at module or class level
    name: "assignment",
    source: String.raw`(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var|static|final|private|public|readonly\s+)*\s*(?<ident>[A-Za-z_][\w]*)\s*(?::\s*(?:boolean|bool)\s*)?(?:bool\s*)?=\s*(?:true|false|True|False)\b`,
    confidence: 0.6,
    languages: ["javascript", "typescript", "python", "go"],
    accept: outsideFunctions,
  },
  {
    // Java fields: public static final boolean ENABLE_X = true;
    name: "java-field",
    source: String.raw`\b(?:boolean|Boolean)\s+(?<ident>[A-Za-z_]\w*)\s*=\s*(?:true|false|Boolean\.TRUE|Boolean\.FALSE)\b`,
    confidence: 0.6,
    languages: ["java"],
    accept: outsideFunctions,
  },
]);
