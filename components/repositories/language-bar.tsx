import { languageShares } from "@/domain/integrations/language-detection";
import { formatPercent } from "@/lib/format";

/** Categorical palette, readable in light and dark themes. */
const COLORS = ["#3b82f6", "#f59e0b", "#10b981", "#ec4899", "#8b5cf6", "#14b8a6", "#ef4444", "#64748b"];

export function LanguageBar({ languages, max = 6 }: { languages: Record<string, number>; max?: number }) {
  const shares = languageShares(languages);
  if (!shares.length) return <p className="text-muted-foreground text-sm">No language data yet.</p>;
  const shown = shares.slice(0, max);
  const other = shares.slice(max).reduce((sum, s) => sum + s.share, 0);
  const segments = other > 0 ? [...shown, { language: "Other", share: other }] : shown;

  return (
    <div className="space-y-3">
      <div className="bg-muted flex h-2 overflow-hidden rounded-full" role="img" aria-label="Language breakdown">
        {segments.map((s, i) => (
          <span key={s.language} style={{ width: `${s.share * 100}%`, backgroundColor: COLORS[i % COLORS.length] }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {segments.map((s, i) => (
          <li key={s.language} className="flex items-center gap-1.5">
            <span className="size-2 rounded-full" style={{ backgroundColor: COLORS[i % COLORS.length] }} aria-hidden />
            <span className="font-medium">{s.language}</span>
            <span className="text-muted-foreground">{formatPercent(s.share)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Compact list of the top languages for table cells. */
export function LanguageList({ languages, max = 3 }: { languages: Record<string, number>; max?: number }) {
  const shares = languageShares(languages).slice(0, max);
  if (!shares.length) return <span className="text-muted-foreground">—</span>;
  return <span>{shares.map((s) => s.language).join(", ")}</span>;
}
