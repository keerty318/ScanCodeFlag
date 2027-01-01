/**
 * Formatting-preserving text helpers: whole-line replacement, dedent/re-indent
 * of kept code, and newline detection. The engine edits the original text in
 * place, so everything outside an edit stays byte-for-byte identical.
 */

export function newlineOf(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function lineStartOf(text: string, pos: number): number {
  const i = text.lastIndexOf("\n", pos - 1);
  return i === -1 ? 0 : i + 1;
}

/** Index just after the line break ending the line that contains `pos` (or text end). */
export function lineEndAfterBreak(text: string, pos: number): number {
  const i = text.indexOf("\n", pos);
  return i === -1 ? text.length : i + 1;
}

export interface LineSpan {
  /** True when only whitespace precedes `start` and follows `end` on their lines. */
  whole: boolean;
  start: number;
  end: number;
  indent: string;
}

/** Expands [start, end) to full lines when the code sits on its own lines. */
export function lineSpan(text: string, start: number, end: number): LineSpan {
  const ls = lineStartOf(text, start);
  const before = text.slice(ls, start);
  const le = lineEndAfterBreak(text, end);
  const after = text.slice(end, le).replace(/\r?\n$/, "");
  const whole = /^[ \t]*$/.test(before) && /^[ \t]*$/.test(after);
  return whole ? { whole, start: ls, end: le, indent: before } : { whole, start, end, indent: (/^[ \t]*/.exec(text.slice(ls)) ?? [""])[0] };
}

/** Removes the common leading indentation and re-indents with `indent`. Blank lines stay empty. */
export function reindent(lines: string[], indent: string): string[] {
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  const common = nonEmpty.reduce<string | null>((acc, l) => {
    const lead = (/^[ \t]*/.exec(l) ?? [""])[0];
    if (acc === null) return lead;
    let i = 0;
    while (i < acc.length && i < lead.length && acc[i] === lead[i]) i++;
    return acc.slice(0, i);
  }, null) ?? "";
  return lines.map((l) => (l.trim() === "" ? "" : indent + l.slice(common.length)));
}

/** Lines of `text` between `{` at `open` and `}` at `close`, without blank first/last lines. */
export function innerBlockLines(text: string, open: number, close: number): string[] {
  const inner = text.slice(open + 1, close);
  const lines = inner.split(/\r?\n/);
  if (lines.length && lines[0]!.trim() === "") lines.shift();
  if (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines;
}
