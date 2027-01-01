import Link from "next/link";
import type { HealthClassification } from "@/domain/dashboard/filters";
import type { TrendPoint } from "@/domain/dashboard/metrics";
import { HEALTH_CHART_COLORS, HEALTH_LABELS } from "@/lib/dashboard/labels";

const WIDTH = 640;
const HEIGHT = 220;
const PAD = { top: 12, right: 12, bottom: 24, left: 32 };

export const TREND_SERIES: HealthClassification[] = ["active", "possibly_stale", "abandoned", "unused", "high_risk"];

function niceMax(value: number) {
  if (value <= 5) return 5;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / magnitude) * magnitude;
}

const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Dependency-free SVG line chart of classification counts per day. Points
 * carry <title> tooltips; an equivalent table is available to screen readers.
 */
export function TrendChart({ points, series = TREND_SERIES }: { points: TrendPoint[]; series?: HealthClassification[] }) {
  const hasData = points.some((p) => p.total > 0);
  const max = niceMax(Math.max(1, ...points.flatMap((p) => series.map((s) => p.byClassification[s]))));
  const innerW = WIDTH - PAD.left - PAD.right;
  const innerH = HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));

  if (!hasData) {
    return (
      <div className="text-muted-foreground grid h-56 place-items-center rounded-lg border border-dashed text-sm">
        Trends appear after the first completed scan.
      </div>
    );
  }

  return (
    <figure className="space-y-3">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-auto w-full" role="img" aria-label="Flag classifications per day over the last 30 days">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(t)} y2={y(t)} className="stroke-border" strokeDasharray={t === 0 ? undefined : "3 3"} />
            <text x={PAD.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px]">
              {Math.round(t)}
            </text>
          </g>
        ))}
        {points.map((p, i) =>
          i % labelEvery === 0 || i === points.length - 1 ? (
            <text key={p.date} x={x(i)} y={HEIGHT - 6} textAnchor="middle" className="fill-muted-foreground text-[10px]">
              {shortDate(p.date)}
            </text>
          ) : null,
        )}
        {series.map((s) => (
          <g key={s}>
            <polyline
              fill="none"
              stroke={HEALTH_CHART_COLORS[s]}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={points.map((p, i) => `${x(i)},${y(p.byClassification[s])}`).join(" ")}
            />
            {points.map((p, i) => (
              <circle key={p.date} cx={x(i)} cy={y(p.byClassification[s])} r={3} fill={HEALTH_CHART_COLORS[s]} className="opacity-0 hover:opacity-100">
                <title>{`${shortDate(p.date)} · ${HEALTH_LABELS[s]}: ${p.byClassification[s]}`}</title>
              </circle>
            ))}
          </g>
        ))}
      </svg>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {series.map((s) => (
          <span key={s} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-full" style={{ backgroundColor: HEALTH_CHART_COLORS[s] }} aria-hidden />
            {HEALTH_LABELS[s]}
          </span>
        ))}
      </figcaption>
      <table className="sr-only">
        <caption>Flag classifications per day</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            {series.map((s) => (
              <th key={s} scope="col">
                {HEALTH_LABELS[s]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.date}>
              <th scope="row">{p.date}</th>
              {series.map((s) => (
                <td key={s}>{p.byClassification[s]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** Stacked bar of the current distribution, each segment linking to /flags. */
export function ClassificationDistribution({ counts, total }: { counts: Record<HealthClassification, number>; total: number }) {
  const order: HealthClassification[] = ["active", "possibly_stale", "abandoned", "unused", "high_risk", "unknown"];
  return (
    <div className="space-y-4">
      <div className="bg-muted flex h-3 overflow-hidden rounded-full" aria-hidden>
        {total > 0 &&
          order.map((c) =>
            counts[c] ? <span key={c} style={{ width: `${(counts[c] / total) * 100}%`, backgroundColor: HEALTH_CHART_COLORS[c] }} /> : null,
          )}
      </div>
      <ul className="space-y-2 text-sm">
        {order.map((c) => (
          <li key={c}>
            <Link href={`/flags?classification=${c}`} className="hover:bg-muted/60 flex items-center justify-between gap-2 rounded-md px-2 py-1">
              <span className="flex items-center gap-2">
                <span className="size-2.5 rounded-full" style={{ backgroundColor: HEALTH_CHART_COLORS[c] }} aria-hidden />
                {HEALTH_LABELS[c]}
              </span>
              <span className="tabular-nums">
                {counts[c]}
                <span className="text-muted-foreground ml-2 inline-block w-10 text-right text-xs">
                  {total ? `${Math.round((counts[c] / total) * 100)}%` : "0%"}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
