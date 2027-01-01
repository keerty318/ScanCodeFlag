import { formatRatio } from "@/domain/evaluation/metrics";
import { formatDuration } from "@/lib/scans/view";
import { cn } from "@/lib/utils";

/**
 * Evaluation charts: server-rendered SVG (no client JS). Every chart has a
 * legend or title naming its series, native <title> tooltips on each mark,
 * sparse direct labels, a recessive hairline grid, and an equivalent table
 * for screen readers and the low-contrast relief rule.
 */

const W = 640;
const H = 220;
const PAD = { top: 16, right: 124, bottom: 28, left: 44 };
const LABEL_GAP = 13;

export interface HistoryPoint {
  label: string;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

const SERIES = [
  { key: "precision", name: "Precision", color: "var(--viz-series-1)" },
  { key: "recall", name: "Recall", color: "var(--viz-series-2)" },
  { key: "f1", name: "F1", color: "var(--viz-series-3)" },
] as const;

/** Precision, recall and F1 per evaluated scan (oldest → newest). One axis: 0–100%. */
export function MetricHistoryChart({ points }: { points: HistoryPoint[] }) {
  if (points.length < 2) {
    return <p className="text-muted-foreground text-sm">A trend needs at least two evaluated scans.</p>;
  }
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (i / (points.length - 1)) * innerW;
  const y = (v: number) => PAD.top + innerH - v * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const last = points.length - 1;

  return (
    <figure className="viz-root space-y-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Precision, recall and F1 for each evaluated scan">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--viz-grid)" strokeWidth={1} />
            <text x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px]">
              {t * 100}%
            </text>
          </g>
        ))}
        {points.map((p, i) => (
          <text key={i} x={x(i)} y={H - 8} textAnchor="middle" className="fill-muted-foreground text-[10px]">
            {p.label}
          </text>
        ))}
        {SERIES.map((s) => {
          const coords = points.map((p, i) => (p[s.key] === null ? null : `${x(i)},${y(p[s.key]!)}`)).filter(Boolean);
          return (
            <g key={s.key}>
              <polyline fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={coords.join(" ")} />
              {points.map((p, i) =>
                p[s.key] === null ? null : (
                  <circle key={i} cx={x(i)} cy={y(p[s.key]!)} r={4} fill={s.color} stroke="var(--card)" strokeWidth={2}>
                    <title>{`${p.label} · ${s.name}: ${formatRatio(p[s.key])}`}</title>
                  </circle>
                ),
              )}
            </g>
          );
        })}
        {/* Direct labels at the line ends, spaced apart so coinciding values never overlap. */}
        {endLabels(points[last]!, y).map((l) => (
          <text key={l.key} x={x(last) + 10} y={l.y} dy="0.32em" className="fill-foreground text-[11px]">
            {l.text}
          </text>
        ))}
      </svg>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {SERIES.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded-full" style={{ backgroundColor: s.color }} aria-hidden />
            {s.name}
          </span>
        ))}
      </figcaption>
      <table className="sr-only">
        <caption>Precision, recall and F1 per evaluated scan</caption>
        <thead>
          <tr>
            <th scope="col">Scan</th>
            {SERIES.map((s) => (
              <th key={s.key} scope="col">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map((p, i) => (
            <tr key={i}>
              <th scope="row">{p.label}</th>
              {SERIES.map((s) => (
                <td key={s.key}>{formatRatio(p[s.key])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** End-of-line labels sorted by position and pushed apart by at least LABEL_GAP px. */
export function endLabels(point: HistoryPoint, y: (v: number) => number): { key: string; y: number; text: string }[] {
  const labels = SERIES.filter((s) => point[s.key] !== null)
    .map((s) => ({ key: s.key, y: y(point[s.key]!), text: `${s.name} ${formatRatio(point[s.key], 0)}` }))
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) {
    if (labels[i]!.y - labels[i - 1]!.y < LABEL_GAP) labels[i]!.y = labels[i - 1]!.y + LABEL_GAP;
  }
  return labels;
}

/** Compact, precise duration for axes and labels: "0", "850 ms", "4.2 s", "1m 5s". */
export function shortDuration(ms: number): string {
  if (ms === 0) return "0";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)} s`;
  return formatDuration(Math.round(ms));
}

/** Scan duration per evaluated scan (columns, one series, oldest → newest). */
export function DurationChart({ scans }: { scans: { label: string; durationMs: number | null }[] }) {
  const measured = scans.filter((s) => s.durationMs !== null);
  if (!measured.length) return <p className="text-muted-foreground text-sm">No measured scan durations yet.</p>;
  const max = Math.max(...measured.map((s) => s.durationMs!));
  const top = niceCeil(max);
  const innerW = W - PAD.left - 16;
  const innerH = H - PAD.top - PAD.bottom;
  const band = innerW / scans.length;
  const barW = Math.min(24, band * 0.6);
  const y = (v: number) => PAD.top + innerH - (v / top) * innerH;
  const ticks = [0, top / 2, top];
  const maxIndex = scans.findIndex((s) => s.durationMs === max);

  return (
    <figure className="viz-root space-y-2">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Duration of each completed scan">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={W - 16} y1={y(t)} y2={y(t)} stroke="var(--viz-grid)" strokeWidth={1} />
            <text x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px]">
              {shortDuration(t)}
            </text>
          </g>
        ))}
        {scans.map((s, i) => {
          const cx = PAD.left + band * i + band / 2;
          if (s.durationMs === null) {
            return (
              <text key={i} x={cx} y={y(0) - 4} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                n/a
              </text>
            );
          }
          const h = Math.max(1, y(0) - y(s.durationMs));
          const r = Math.min(4, h / 2, barW / 2);
          const x0 = cx - barW / 2;
          const yTop = y(0) - h;
          // Rounded data end (top), square at the baseline.
          const d = `M${x0},${y(0)} V${yTop + r} Q${x0},${yTop} ${x0 + r},${yTop} H${x0 + barW - r} Q${x0 + barW},${yTop} ${x0 + barW},${yTop + r} V${y(0)} Z`;
          return (
            <g key={i}>
              <path d={d} fill="var(--viz-series-1)">
                <title>{`${s.label}: ${shortDuration(s.durationMs)}`}</title>
              </path>
              {(i === maxIndex || i === scans.length - 1) && (
                <text x={cx} y={yTop - 6} textAnchor="middle" className="fill-foreground text-[10px]">
                  {shortDuration(s.durationMs)}
                </text>
              )}
              <text x={cx} y={H - 8} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                {s.label}
              </text>
            </g>
          );
        })}
      </svg>
      <table className="sr-only">
        <caption>Duration per completed scan</caption>
        <tbody>
          {scans.map((s, i) => (
            <tr key={i}>
              <th scope="row">{s.label}</th>
              <td>{s.durationMs === null ? "not measured" : shortDuration(s.durationMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * magnitude >= value) return step * magnitude;
  return 10 * magnitude;
}

/** Multi-class confusion matrix as a table with sequential (one-hue) cell shading. */
export function ConfusionMatrixTable({
  actualLabels,
  predictedLabels,
  matrix,
  labelFor,
  actualTitle = "Expected",
}: {
  actualLabels: string[];
  predictedLabels: string[];
  matrix: number[][];
  labelFor: (label: string) => string;
  /** What the rows are: the answer key in benchmarks, the reviewer's class on real data. */
  actualTitle?: string;
}) {
  const max = Math.max(1, ...matrix.flat());
  return (
    <div className="viz-root overflow-x-auto">
      <table className="w-full border-separate border-spacing-0.5 text-sm">
        <caption className="text-muted-foreground mb-2 text-left text-xs">Rows: {actualTitle.toLowerCase()}. Columns: predicted by the analysis. The diagonal is agreement.</caption>
        <thead>
          <tr>
            <th scope="col" className="text-muted-foreground p-2 text-left text-xs font-medium">
              {actualTitle} ↓ / Predicted →
            </th>
            {predictedLabels.map((p) => (
              <th key={p} scope="col" className="text-muted-foreground p-2 text-center text-xs font-medium">
                {labelFor(p)}
              </th>
            ))}
            <th scope="col" className="text-muted-foreground p-2 text-right text-xs font-medium">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {actualLabels.map((actual, i) => (
            <tr key={actual}>
              <th scope="row" className="p-2 text-left text-xs font-medium whitespace-nowrap">
                {labelFor(actual)}
              </th>
              {predictedLabels.map((predicted, j) => {
                const n = matrix[i]![j]!;
                const share = n / max;
                return (
                  <td
                    key={predicted}
                    className={cn("rounded-md p-2 text-center tabular-nums", i === j && "ring-foreground/30 ring-1 ring-inset", share > 0.55 ? "font-semibold text-white" : "text-foreground")}
                    style={{ backgroundColor: n === 0 ? "transparent" : `color-mix(in oklab, var(--viz-seq) ${Math.round(15 + share * 75)}%, var(--card))` }}
                    title={`${actualTitle} ${labelFor(actual)}, predicted ${labelFor(predicted)}: ${n}`}
                  >
                    {n === 0 ? <span className="text-muted-foreground">0</span> : n}
                    {i === j && <span className="sr-only"> (correct)</span>}
                  </td>
                );
              })}
              <td className="text-muted-foreground p-2 text-right tabular-nums">{matrix[i]!.reduce((a, b) => a + b, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 2×2 stale-detection matrix. */
export function BinaryMatrix({ tp, fp, fn, tn }: { tp: number; fp: number; fn: number; tn: number }) {
  const cell = (label: string, n: number, hint: string, good: boolean) => (
    <td className={cn("rounded-lg border p-3 text-center", good ? "bg-emerald-500/5" : n > 0 ? "bg-red-500/5" : "")}>
      <div className="text-2xl font-semibold tabular-nums">{n}</div>
      <div className="text-xs font-medium">{label}</div>
      <div className="text-muted-foreground text-xs">{hint}</div>
    </td>
  );
  return (
    <table className="w-full border-separate border-spacing-1 text-sm">
      <caption className="text-muted-foreground mb-2 text-left text-xs">Positive = a flag that should be cleaned up (Possibly Stale, Abandoned or Unused).</caption>
      <thead>
        <tr>
          <th />
          <th scope="col" className="text-muted-foreground p-1 text-xs font-medium">
            Predicted stale
          </th>
          <th scope="col" className="text-muted-foreground p-1 text-xs font-medium">
            Predicted not stale
          </th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row" className="text-muted-foreground p-1 text-left text-xs font-medium">
            Actually stale
          </th>
          {cell("True positives", tp, "correctly detected", true)}
          {cell("False negatives", fn, "missed", false)}
        </tr>
        <tr>
          <th scope="row" className="text-muted-foreground p-1 text-left text-xs font-medium">
            Not stale
          </th>
          {cell("False positives", fp, "wrongly flagged", false)}
          {cell("True negatives", tn, "correctly left alone", true)}
        </tr>
      </tbody>
    </table>
  );
}

/** Horizontal 0–100% bar for a ratio inside tables (one hue; "—" when undefined). */
export function RatioBar({ value, label }: { value: number | null; label: string }) {
  return (
    <span className="viz-root flex items-center gap-2">
      <span className="bg-muted h-1.5 w-20 overflow-hidden rounded-full" aria-hidden>
        {value !== null && <span className="block h-full rounded-full" style={{ width: `${value * 100}%`, backgroundColor: "var(--viz-series-1)" }} />}
      </span>
      <span className="tabular-nums" aria-label={`${label}: ${formatRatio(value)}`}>
        {formatRatio(value)}
      </span>
    </span>
  );
}
