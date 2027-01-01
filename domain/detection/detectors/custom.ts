import { DYNAMIC, Q, callPrefix, runPatterns, type PatternDef } from "@/domain/detection/detectors/base";
import type { FeatureFlagDetector } from "@/domain/detection/types";

/**
 * Organization-configurable detection:
 *   - functionNames: extra flag helpers, matched as `name("key")` (from settings.scanning.sdkFunctionNames)
 *   - patterns: raw regular expressions with a named group `key`
 * Custom regexes are validated: bounded length, must compile, must capture
 * `key`, and must not contain nested quantifiers (catastrophic backtracking).
 */

export interface CustomPattern {
  name: string;
  regex: string;
  confidence?: number;
}

export interface CustomPatternConfig {
  functionNames?: string[];
  patterns?: CustomPattern[];
}

export class CustomPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomPatternError";
  }
}

const MAX_PATTERN_LENGTH = 300;
const FUNCTION_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
/** (x+)+, (x*)*, (x+)*, (x|y+)+ … the classic ReDoS shapes. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

export function validateCustomPattern(pattern: CustomPattern): void {
  if (!/^[\w.-]{1,40}$/.test(pattern.name)) throw new CustomPatternError(`Invalid pattern name "${pattern.name}".`);
  if (pattern.regex.length > MAX_PATTERN_LENGTH) throw new CustomPatternError(`Pattern "${pattern.name}" is longer than ${MAX_PATTERN_LENGTH} characters.`);
  if (!pattern.regex.includes("(?<key>")) throw new CustomPatternError(`Pattern "${pattern.name}" must capture the flag key as (?<key>...).`);
  if (NESTED_QUANTIFIER.test(pattern.regex)) throw new CustomPatternError(`Pattern "${pattern.name}" has nested quantifiers, which can hang the scanner.`);
  try {
    new RegExp(pattern.regex, "gd");
  } catch (error) {
    throw new CustomPatternError(`Pattern "${pattern.name}" is not a valid regular expression: ${(error as Error).message}`);
  }
  if (pattern.confidence !== undefined && !(pattern.confidence > 0 && pattern.confidence <= 1)) {
    throw new CustomPatternError(`Pattern "${pattern.name}" confidence must be between 0 and 1.`);
  }
}

export function createCustomPatternDetector(config: CustomPatternConfig): FeatureFlagDetector {
  const names = (config.functionNames ?? []).filter((n) => n.trim());
  for (const n of names) {
    if (!FUNCTION_NAME.test(n)) throw new CustomPatternError(`Invalid function name "${n}".`);
  }
  for (const p of config.patterns ?? []) validateCustomPattern(p);

  const defs: PatternDef[] = [];
  if (names.length) {
    // Qualified names (sdk.check) match exactly; bare names must not be preceded by a dot.
    const bare = names.filter((n) => !n.includes("."));
    const qualified = names.filter((n) => n.includes("."));
    if (bare.length) {
      defs.push({
        name: "function",
        source: String.raw`(?<![\w$.])` + callPrefix(bare).replace("(?<![\\w$])", "") + Q + String.raw`\s*[,)]`,
        confidence: 0.9,
        dynamic: String.raw`(?<![\w$.])` + callPrefix(bare).replace("(?<![\\w$])", "") + DYNAMIC,
      });
    }
    for (const q of qualified) {
      defs.push({
        name: `function:${q}`,
        source: String.raw`(?<![\w$.])${q.replace(/\./g, String.raw`\s*\.\s*`)}\s*\(\s*` + Q + String.raw`\s*[,)]`,
        confidence: 0.9,
      });
    }
  }
  for (const p of config.patterns ?? []) {
    defs.push({ name: `pattern:${p.name}`, source: p.regex, confidence: p.confidence ?? 0.9 });
  }

  return {
    id: "custom",
    name: "Custom patterns",
    languages: "all",
    detect: (file) => runPatterns("custom", defs, file),
  };
}
