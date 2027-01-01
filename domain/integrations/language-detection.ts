/**
 * Deterministic language detection from file paths, used when a provider has
 * no languages API and to pick which files the scanner should parse.
 */

const EXTENSIONS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  go: "Go",
  java: "Java",
  kt: "Kotlin",
  kts: "Kotlin",
  rb: "Ruby",
  cs: "C#",
  php: "PHP",
  swift: "Swift",
  rs: "Rust",
  scala: "Scala",
  dart: "Dart",
  vue: "Vue",
  svelte: "Svelte",
  ex: "Elixir",
  exs: "Elixir",
  c: "C",
  h: "C",
  cpp: "C++",
  cc: "C++",
  hpp: "C++",
};

const IGNORED_SEGMENTS = ["node_modules/", "vendor/", "dist/", "build/", ".git/", "__generated__/"];

export function languageForPath(path: string): string | null {
  if (IGNORED_SEGMENTS.some((s) => path.includes(s)) || path.endsWith(".min.js") || path.endsWith(".d.ts")) {
    return null;
  }
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return path.includes(".") ? (EXTENSIONS[ext] ?? null) : null;
}

/** Sums sizes (or counts files when size is unknown) per language. */
export function detectLanguagesFromFiles(files: { path: string; size?: number | null }[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const file of files) {
    const language = languageForPath(file.path);
    if (language) totals[language] = (totals[language] ?? 0) + (file.size ?? 1);
  }
  return totals;
}

export function primaryLanguage(languages: Record<string, number>): string | null {
  let best: string | null = null;
  let max = -1;
  for (const [language, bytes] of Object.entries(languages)) {
    if (bytes > max) {
      best = language;
      max = bytes;
    }
  }
  return best;
}

/** Languages with their share of the total, largest first. */
export function languageShares(languages: Record<string, number>): { language: string; share: number }[] {
  const total = Object.values(languages).reduce((a, b) => a + b, 0);
  if (!total) return [];
  return Object.entries(languages)
    .map(([language, bytes]) => ({ language, share: bytes / total }))
    .sort((a, b) => b.share - a.share);
}
