import type { CSSProperties, MouseEvent } from "react";
import type { HeatmapModel } from "./statsData";

/**
 * Lightweight SVG/CSS charts for the Stats tab. Shapes are drawn in a
 * stretchable viewBox and text stays in HTML so labels never distort.
 */

const VIEW_W = 1000;
const VIEW_H = 100;

export interface ChartAxis {
  top?: string;
  start?: string;
  end?: string;
  ticks?: string[];
}

function Axis({ axis }: { axis?: ChartAxis }) {
  if (!axis) return null;
  return (
    <>
      {axis.top && <span className="stats-chart-top">{axis.top}</span>}
      {axis.ticks ? (
        <div className="stats-chart-axis stats-chart-ticks">
          {axis.ticks.map((tick, i) => <span key={`${tick}-${i}`}>{tick}</span>)}
        </div>
      ) : (axis.start || axis.end) && (
        <div className="stats-chart-axis">
          <span>{axis.start}</span>
          <span>{axis.end}</span>
        </div>
      )}
    </>
  );
}

export function BarChart({
  values,
  titles,
  axis,
  ariaLabel,
  highlightLast = false,
  height = 140,
}: {
  values: number[];
  titles?: string[];
  axis?: ChartAxis;
  ariaLabel: string;
  highlightLast?: boolean;
  height?: number;
}) {
  const max = Math.max(0, ...values);
  const count = Math.max(1, values.length);
  const slot = VIEW_W / count;
  const gap = count > 120 ? 0 : slot * (count > 45 ? 0.18 : 0.28);
  return (
    <figure className="stats-chart" aria-label={ariaLabel}>
      <Axis axis={axis} />
      <svg
        className="stats-chart-svg"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="none"
        style={{ height }}
        role="img"
        aria-label={ariaLabel}
      >
        <line className="stats-chart-grid" x1="0" x2={VIEW_W} y1="0.5" y2="0.5" vectorEffect="non-scaling-stroke" />
        <line className="stats-chart-baseline" x1="0" x2={VIEW_W} y1={VIEW_H - 0.5} y2={VIEW_H - 0.5} vectorEffect="non-scaling-stroke" />
        {values.map((value, i) => {
          const h = max > 0 && value > 0 ? Math.max(1.5, (value / max) * (VIEW_H - 2)) : 0;
          return (
            <g key={i}>
              <rect
                className="stats-chart-hit"
                x={i * slot}
                y={0}
                width={slot}
                height={VIEW_H}
              >
                {titles?.[i] && <title>{titles[i]}</title>}
              </rect>
              {h > 0 && (
                <rect
                  className={`stats-chart-bar${highlightLast && i === values.length - 1 ? " is-current" : ""}`}
                  x={i * slot + gap / 2}
                  y={VIEW_H - h}
                  width={Math.max(0.5, slot - gap)}
                  height={h}
                  pointerEvents="none"
                />
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

export function LineChart({
  values,
  titles,
  axis,
  ariaLabel,
  height = 120,
}: {
  values: Array<number | null>;
  titles?: string[];
  axis?: ChartAxis;
  ariaLabel: string;
  height?: number;
}) {
  const present = values.filter((v): v is number => v !== null && v > 0);
  const max = Math.max(0, ...present);
  const count = values.length;
  const x = (i: number) => (count <= 1 ? VIEW_W / 2 : (i / (count - 1)) * VIEW_W);
  const y = (v: number) => VIEW_H - 2 - (max > 0 ? (v / max) * (VIEW_H - 6) : 0);
  const segments: string[] = [];
  let current: string[] = [];
  values.forEach((value, i) => {
    if (value === null || value <= 0) {
      if (current.length) segments.push(current.join(" "));
      current = [];
      return;
    }
    current.push(`${x(i).toFixed(2)},${y(value).toFixed(2)}`);
  });
  if (current.length) segments.push(current.join(" "));
  // Connect isolated readings across days without data, like the reference chart.
  const joined = values
    .map((value, i) => (value !== null && value > 0 ? `${x(i).toFixed(2)},${y(value).toFixed(2)}` : null))
    .filter(Boolean)
    .join(" ");
  const slot = VIEW_W / Math.max(1, count);
  return (
    <figure className="stats-chart" aria-label={ariaLabel}>
      <Axis axis={axis} />
      <svg
        className="stats-chart-svg"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="none"
        style={{ height }}
        role="img"
        aria-label={ariaLabel}
      >
        <line className="stats-chart-grid" x1="0" x2={VIEW_W} y1="0.5" y2="0.5" vectorEffect="non-scaling-stroke" />
        <line className="stats-chart-baseline" x1="0" x2={VIEW_W} y1={VIEW_H - 0.5} y2={VIEW_H - 0.5} vectorEffect="non-scaling-stroke" />
        {present.length > 1 && (
          <polyline className="stats-chart-line" points={joined} vectorEffect="non-scaling-stroke" />
        )}
        {present.length === 1 && segments.map((points) => {
          const [px, py] = points.split(",").map(Number);
          return (
            <line
              key={points}
              className="stats-chart-line"
              x1={Math.max(0, px - 6)}
              x2={Math.min(VIEW_W, px + 6)}
              y1={py}
              y2={py}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {titles && values.map((_, i) => (
          <rect key={i} className="stats-chart-hit" x={i * slot} y={0} width={slot} height={VIEW_H}>
            <title>{titles[i]}</title>
          </rect>
        ))}
      </svg>
    </figure>
  );
}

export function Heatmap({
  model,
  monthLabels,
  weekdayLabels,
  cellTitle,
  selected,
  onSelect,
  ariaLabel,
}: {
  model: HeatmapModel;
  monthLabels: Array<{ column: number; label: string }>;
  weekdayLabels: string[];
  cellTitle: (cell: HeatmapModel["weeks"][number][number]) => string;
  selected?: string | null;
  onSelect?: (date: string) => void;
  ariaLabel: string;
}) {
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-date]");
    if (target?.dataset.date && onSelect) onSelect(target.dataset.date);
  };
  const style = { "--stats-heatmap-weeks": model.weekCount } as CSSProperties;
  return (
    <div className="stats-heatmap" style={style} aria-label={ariaLabel} role="figure">
      <div className="stats-heatmap-months" aria-hidden="true">
        {monthLabels.map(({ column, label }) => (
          <span key={`${column}-${label}`} style={{ gridColumnStart: column + 1 }}>{label}</span>
        ))}
      </div>
      <div className="stats-heatmap-weekdays" aria-hidden="true">
        {weekdayLabels.map((label, i) => <span key={i}>{label}</span>)}
      </div>
      <div className="stats-heatmap-grid" onClick={handleClick}>
        {model.weeks.map((week, column) => (
          <div className="stats-heatmap-week" key={week[0]?.date ?? column}>
            {week.map((cell) => (
              <div
                key={cell.date}
                className={[
                  "stats-heatmap-cell",
                  `level-${cell.level}`,
                  cell.inPeriod ? "" : "is-outside",
                  cell.future ? "is-future" : "",
                  selected === cell.date ? "is-selected" : "",
                ].filter(Boolean).join(" ")}
                data-date={cell.inPeriod && !cell.future ? cell.date : undefined}
                title={cell.inPeriod ? cellTitle(cell) : undefined}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
