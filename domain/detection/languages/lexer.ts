/**
 * Single-pass lexical masking shared by the language adapters. Produces:
 *   code      – comments blanked (strings kept, so keys stay readable)
 *   structure – comments and string *contents* blanked (for brace/indent analysis)
 *   strings   – [start, end) ranges of string literals including quotes
 * Blanking replaces characters with spaces and keeps newlines, so offsets and
 * line numbers always match the original file.
 */

export interface LexerSpec {
  lineComments: string[];
  blockComments: [string, string][];
  /** Quote delimiters, longest first (e.g. '"""' before '"'). */
  quotes: { open: string; close: string; escapes: boolean; multiline: boolean }[];
  /** Characters that may prefix a string (Python r/b/f/u). */
  stringPrefixes?: RegExp;
}

export interface LexResult {
  code: string;
  structure: string;
  strings: [number, number][];
}

function blank(chars: string[], from: number, to: number) {
  for (let i = from; i < to; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
}

export function lex(source: string, spec: LexerSpec): LexResult {
  const code = source.split("");
  const structure = source.split("");
  const strings: [number, number][] = [];
  let i = 0;
  const n = source.length;

  outer: while (i < n) {
    for (const marker of spec.lineComments) {
      if (source.startsWith(marker, i)) {
        let end = source.indexOf("\n", i);
        if (end === -1) end = n;
        blank(code, i, end);
        blank(structure, i, end);
        i = end;
        continue outer;
      }
    }
    for (const [open, close] of spec.blockComments) {
      if (source.startsWith(open, i)) {
        let end = source.indexOf(close, i + open.length);
        end = end === -1 ? n : end + close.length;
        blank(code, i, end);
        blank(structure, i, end);
        i = end;
        continue outer;
      }
    }
    for (const q of spec.quotes) {
      if (source.startsWith(q.open, i)) {
        // Python string prefixes (r"", f"", b"") belong to the literal.
        let start = i;
        while (start > 0 && spec.stringPrefixes?.test(source[start - 1]!) && !/[A-Za-z0-9_]/.test(source[start - 2] ?? "")) start--;
        let j = i + q.open.length;
        let closed = false;
        while (j < n) {
          if (q.escapes && source[j] === "\\") {
            j += 2;
            continue;
          }
          if (!q.multiline && source[j] === "\n") break;
          if (source.startsWith(q.close, j)) {
            j += q.close.length;
            closed = true;
            break;
          }
          j++;
        }
        const end = closed ? j : Math.min(j, n);
        strings.push([start, end]);
        blank(structure, i + q.open.length, closed ? end - q.close.length : end);
        i = end;
        continue outer;
      }
    }
    i++;
  }
  return { code: code.join(""), structure: structure.join(""), strings };
}

/** Binary search: is `index` inside any [start, end) range? */
export function insideRange(ranges: [number, number][], index: number): [number, number] | null {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [s, e] = ranges[mid]!;
    if (index < s) hi = mid - 1;
    else if (index >= e) lo = mid + 1;
    else return ranges[mid]!;
  }
  return null;
}

export function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  return starts;
}

/** 1-based line and column for an offset. */
export function position(starts: number[], index: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo]! + 1 };
}
