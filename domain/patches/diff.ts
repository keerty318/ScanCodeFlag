import { structuredPatch } from "diff";

/**
 * Unified diffs (git-style headers, 3 lines of context) and a parser for
 * rendering them. Line diffing uses jsdiff's Myers implementation.
 */

export interface DiffStats {
  additions: number;
  deletions: number;
}

export interface FileDiff extends DiffStats {
  path: string;
  text: string;
  /** Original-file line numbers removed by the diff (1-based). */
  removedLines: number[];
  /** Original-file line ranges touched by each hunk. */
  hunkRanges: { start: number; end: number }[];
}

export class DiffService {
  constructor(private readonly context = 3) {}

  fileDiff(path: string, before: string, after: string): FileDiff {
    const patch = structuredPatch(`a/${path}`, `b/${path}`, before, after, "", "", { context: this.context });
    let additions = 0;
    let deletions = 0;
    const removedLines: number[] = [];
    const hunkRanges: { start: number; end: number }[] = [];
    const body: string[] = [];
    for (const h of patch.hunks) {
      body.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
      let oldLine = h.oldStart;
      for (const line of h.lines) {
        body.push(line);
        if (line.startsWith("-")) {
          deletions++;
          removedLines.push(oldLine++);
        } else if (line.startsWith("+")) additions++;
        else if (line.startsWith(" ")) oldLine++;
      }
      hunkRanges.push({ start: h.oldStart, end: h.oldStart + Math.max(h.oldLines, 1) - 1 });
    }
    const text = body.length ? [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...body].join("\n") + "\n" : "";
    return { path, text, additions, deletions, removedLines, hunkRanges };
  }

  combine(diffs: readonly FileDiff[]): string {
    return diffs.map((d) => d.text).join("");
  }
}

// ---------------------------------------------------------------- parsing (UI)

export type DiffLineKind = "add" | "remove" | "context" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
}

export interface ParsedFileDiff {
  path: string;
  hunks: { header: string; lines: DiffLine[] }[];
  additions: number;
  deletions: number;
}

/** Parses the unified diff produced by DiffService (multi-file). */
export function parseUnifiedDiff(text: string): ParsedFileDiff[] {
  const files: ParsedFileDiff[] = [];
  let file: ParsedFileDiff | null = null;
  let hunk: { header: string; lines: DiffLine[] } | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = { path: raw.replace(/^diff --git a\/(.*) b\/.*$/, "$1"), hunks: [], additions: 0, deletions: 0 };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file || raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (raw.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: raw.slice(1), oldNumber: null, newNumber: newNo++ });
      file.additions++;
    } else if (raw.startsWith("-")) {
      hunk.lines.push({ kind: "remove", text: raw.slice(1), oldNumber: oldNo++, newNumber: null });
      file.deletions++;
    } else if (raw.startsWith(" ")) {
      hunk.lines.push({ kind: "context", text: raw.slice(1), oldNumber: oldNo++, newNumber: newNo++ });
    } else if (raw.startsWith("\\")) {
      hunk.lines.push({ kind: "meta", text: raw, oldNumber: null, newNumber: null });
    }
  }
  return files;
}
