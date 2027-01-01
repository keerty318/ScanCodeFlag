import { insideRange } from "@/domain/detection/languages/lexer";
import type {
  FeatureFlagDetector,
  Language,
  PreparedFile,
  RawMatch,
  RawUnresolved,
} from "@/domain/detection/types";

/** Flag keys accepted from string literals (same alphabet as the data model). */
export const FLAG_KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** A quoted string literal argument, captured as `key`. */
export const Q = String.raw`(?<q>["'\x60])(?<key>[^"'\x60\n\\]{1,200})\k<q>`;
/** A dynamic (non-literal) argument: identifier/member, template with ${}, or concatenation. */
export const DYNAMIC = String.raw`(?<dyn>\x60[^\x60\n]*\$\{|[A-Za-z_$][\w$.]*\s*(?:[,)]|\+)|["'][^"'\n]*["']\s*\+)`;

export interface PatternDef {
  /** Short name, part of detectionMethod. */
  name: string;
  /** Regex source; defines a named group `key` (string literal), `ident` (identifier) or `keys` (list). */
  source: string;
  flags?: string;
  confidence: number;
  languages?: readonly Language[];
  /** Validate/transform the captured key; return null to reject. */
  accept?: (key: string, file: PreparedFile, match: RegExpExecArray) => string | null;
  /** Companion regex reporting dynamic (unresolvable) keys for the same API. */
  dynamic?: string;
}

/** Offset of a named group (requires the regex `d` flag). */
function groupIndex(match: RegExpExecArray, group: string): number {
  return match.indices?.groups?.[group]?.[0] ?? -1;
}

/**
 * Runs pattern definitions over the comment-free `code` text. A match counts
 * only if the API call itself is code (not inside a string literal) and a
 * quoted key is exactly one string literal.
 */
export function runPatterns(
  detector: string,
  patterns: readonly PatternDef[],
  file: PreparedFile,
): { matches: RawMatch[]; unresolved: RawUnresolved[] } {
  const matches: RawMatch[] = [];
  const unresolved: RawUnresolved[] = [];

  for (const p of patterns) {
    if (p.languages && !p.languages.includes(file.language)) continue;
    const regex = new RegExp(p.source, `g${p.flags ?? ""}d`);
    for (const m of file.code.matchAll(regex)) {
      const match = m as RegExpExecArray;
      // The API call must be code. (A match may *start* at a quote, e.g. a quoted object key.)
      const enclosing = insideRange(file.strings, match.index);
      if (enclosing && enclosing[0] !== match.index) continue;

      if (match.groups?.keys !== undefined) {
        // List form, e.g. getTreatments(['a', 'b']).
        const listStart = groupIndex(match, "keys");
        for (const item of match.groups.keys.matchAll(/(["'`])([^"'`\n]{1,200})\1/g)) {
          const key = item[2]!;
          if (FLAG_KEY.test(key)) {
            matches.push({ flagKey: key, index: listStart + item.index! + 1, detector, pattern: p.name, confidence: p.confidence });
          }
        }
        continue;
      }

      const isLiteral = match.groups?.key !== undefined;
      const raw = match.groups?.key ?? match.groups?.ident;
      if (raw === undefined) continue;
      const index = groupIndex(match, isLiteral ? "key" : "ident");
      if (isLiteral) {
        // The key must be a whole string literal (rejects "a" + b and nested quotes).
        const literal = insideRange(file.strings, index - 1);
        if (!literal || literal[0] !== index - 1 || literal[1] !== index + raw.length + 1) continue;
      }
      const key = p.accept ? p.accept(raw, file, match) : raw;
      if (!key || !FLAG_KEY.test(key)) continue;
      matches.push({ flagKey: key, index, detector, pattern: p.name, confidence: p.confidence });
    }

    if (p.dynamic) {
      const regex = new RegExp(p.dynamic, `g${p.flags ?? ""}d`);
      for (const m of file.code.matchAll(regex)) {
        const match = m as RegExpExecArray;
        if (insideRange(file.strings, match.index)) continue;
        const dyn = match.groups?.dyn ?? "";
        unresolved.push({
          index: match.index,
          detector,
          pattern: p.name,
          reason: dyn.includes("+") ? "concatenation" : "dynamic-key",
        });
      }
    }
  }
  return { matches, unresolved };
}

export function patternDetector(
  id: string,
  name: string,
  languages: readonly Language[] | "all",
  patterns: readonly PatternDef[],
): FeatureFlagDetector {
  return { id, name, languages, detect: (file) => runPatterns(id, patterns, file) };
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `fn(` for a list of function names, optionally on a receiver matching `receiver`. */
export function callPrefix(names: readonly string[], receiver?: string): string {
  const fns = names.map(escapeRegex).join("|");
  return `${receiver ? `${receiver}\\s*\\.\\s*` : "(?<![\\w$])"}(?:${fns})\\s*\\(\\s*`;
}
