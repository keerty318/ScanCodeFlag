import "server-only";
import { createHighlighter, type Highlighter } from "shiki";

/**
 * Server-side syntax highlighting (Shiki). Runs only on the server, so no
 * highlighter code ships to the browser. Shiki HTML-escapes the source; the
 * output is safe to inject. Dual themes follow the app's light/dark mode via
 * CSS variables (see .shiki rules in app/globals.css).
 */

const LANGS = ["javascript", "typescript", "tsx", "jsx", "python", "java", "go"] as const;
type HighlightLang = (typeof LANGS)[number] | "text";

let highlighter: Promise<Highlighter> | undefined;

function getHighlighter() {
  highlighter ??= createHighlighter({ themes: ["github-light", "github-dark"], langs: [...LANGS] });
  return highlighter;
}

/** Detection-engine language (or file extension) → Shiki language. */
export function toHighlightLang(language: string, filePath = ""): HighlightLang {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "tsx") return "tsx";
  if (ext === "jsx") return "jsx";
  const lang = language.toLowerCase();
  return (LANGS as readonly string[]).includes(lang) ? (lang as HighlightLang) : "text";
}

export async function highlightCode(code: string, language: string, filePath?: string): Promise<string> {
  const h = await getHighlighter();
  return h.codeToHtml(code, {
    lang: toHighlightLang(language, filePath),
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: "light",
  });
}
