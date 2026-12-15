import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import { Heatmap } from "./StatsCharts";
import {
  availableHeatmapYears,
  buildHeatmap,
  computeStreaks,
  formatDate,
  formatDuration,
  formatNumber,
  monthLabel,
  weekdayLabel,
  type DayTotals,
  type HeatmapMetric,
  type HeatmapPeriod,
} from "./statsData";

export function ActivityHeatmap({
  days,
  todayKey,
  locale,
  selectedDate,
  onSelectDate,
}: {
  days: DayTotals;
  todayKey: string;
  locale: string;
  selectedDate: string | null;
  onSelectDate: (date: string) => void;
}) {
  const t = useTranslation();
  const [metric, setMetric] = useState<HeatmapMetric>("characters");
  const [period, setPeriod] = useState<HeatmapPeriod>({ kind: "past" });
  const years = useMemo(() => availableHeatmapYears(days, todayKey), [days, todayKey]);
  // Period options run from the rolling year back through each calendar year.
  const options: HeatmapPeriod[] = useMemo(
    () => [{ kind: "past" }, ...years.map((year) => ({ kind: "year" as const, year }))],
    [years],
  );
  const index = Math.max(0, options.findIndex((o) =>
    o.kind === period.kind && (o.kind === "past" || (period.kind === "year" && o.year === period.year))));
  useEffect(() => {
    if (period.kind === "year" && !years.includes(period.year)) setPeriod({ kind: "past" });
  }, [period, years]);

  const streaks = useMemo(() => computeStreaks(days, todayKey), [days, todayKey]);
  const model = useMemo(() => buildHeatmap(days, period, metric, todayKey), [days, period, metric, todayKey]);
  const monthLabels = useMemo(() => {
    const labels: Array<{ column: number; label: string }> = [];
    let lastColumn = -3;
    for (const month of model.months) {
      // Skip a label that would collide with the previous one.
      if (month.column - lastColumn < 3) continue;
      labels.push({ column: month.column, label: monthLabel(month.month, locale) });
      lastColumn = month.column;
    }
    return labels;
  }, [model, locale]);
  const weekdayLabels = useMemo(
    () => Array.from({ length: 7 }, (_, i) => (i % 2 === 1 ? weekdayLabel(i, locale) : "")),
    [locale],
  );

  const periodLabel = period.kind === "past" ? t("stats.heatmap.pastYear") : String(period.year);
  const summary = period.kind === "past"
    ? t("stats.heatmap.summaryPast", { count: model.daysRead, weeks: 53 })
    : t("stats.heatmap.summaryYear", { count: model.daysRead, year: period.year });

  return (
    <section className="stats-card stats-heatmap-card" aria-label={t("stats.heatmap.label")}>
      <header className="stats-heatmap-header">
        <div className="stats-streak">
          <span className="stats-streak-icon" aria-hidden="true">🔥</span>
          <strong>{formatNumber(streaks.current, locale)}</strong>
          <span>{t("stats.heatmap.dayStreak")}</span>
        </div>
        <div className="stats-streak-meta">
          <span>{t("stats.heatmap.longest")} <strong>{t("stats.heatmap.days", { count: formatNumber(streaks.longest, locale) })}</strong></span>
          <span>{t("stats.heatmap.daysRead")} <strong>{formatNumber(streaks.daysRead, locale)}</strong></span>
        </div>
      </header>

      <div className="stats-heatmap-controls">
        <div className="stats-segmented" role="group" aria-label={t("stats.heatmap.metric")}>
          {(["characters", "time"] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={metric === value ? "is-active" : ""}
              aria-pressed={metric === value}
              onClick={() => setMetric(value)}
            >
              {t(value === "characters" ? "stats.metric.characters" : "stats.metric.time")}
            </button>
          ))}
        </div>
        <div className="stats-period-nav">
          <button
            type="button"
            className="stats-icon-button"
            aria-label={t("stats.heatmap.older")}
            title={t("stats.heatmap.older")}
            disabled={index >= options.length - 1}
            onClick={() => setPeriod(options[Math.min(options.length - 1, index + 1)])}
          >
            ‹
          </button>
          <span className="stats-period-label">{periodLabel}</span>
          <button
            type="button"
            className="stats-icon-button"
            aria-label={t("stats.heatmap.newer")}
            title={t("stats.heatmap.newer")}
            disabled={index <= 0}
            onClick={() => setPeriod(options[Math.max(0, index - 1)])}
          >
            ›
          </button>
        </div>
      </div>

      <div className="stats-heatmap-scroll">
        <Heatmap
          model={model}
          monthLabels={monthLabels}
          weekdayLabels={weekdayLabels}
          selected={selectedDate}
          onSelect={onSelectDate}
          ariaLabel={t("stats.heatmap.label")}
          cellTitle={(cell) => cell.characters > 0 || cell.seconds > 0
            ? t("stats.heatmap.cellTitle", {
              date: formatDate(cell.date, locale, true),
              chars: formatNumber(cell.characters, locale),
              time: formatDuration(cell.seconds, t),
            })
            : t("stats.heatmap.cellEmpty", { date: formatDate(cell.date, locale, true) })}
        />
      </div>

      <footer className="stats-heatmap-footer">
        <span>{summary}</span>
        <span className="stats-heatmap-legend" aria-hidden="true">
          {t("stats.heatmap.less")}
          {[0, 1, 2, 3, 4].map((level) => <i key={level} className={`stats-heatmap-cell level-${level}`} />)}
          {t("stats.heatmap.more")}
        </span>
      </footer>
    </section>
  );
}
