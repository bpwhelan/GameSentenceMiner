import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import { menuSelection, menuTarget, useContextMenu } from "../ContextMenu";
import { BarChart, LineChart } from "./StatsCharts";
import { libraryTitles, type LibraryGame } from "./statsApi";
import {
  bucketRange,
  formatCompact,
  formatDate,
  formatDuration,
  formatNumber,
  granularityFor,
  peakHour,
  speedPerHour,
  summarizeRange,
  toDateKey,
  type DateRange,
  type DayTotals,
  type GameRow,
  type RangePreset,
} from "./statsData";

type PresetOption = { id: Exclude<RangePreset, "custom">; labelKey: string };

const CALENDAR_PRESETS: PresetOption[] = [
  { id: "today", labelKey: "stats.range.today" },
  { id: "thisWeek", labelKey: "stats.range.thisWeek" },
  { id: "thisMonth", labelKey: "stats.range.thisMonth" },
  { id: "thisYear", labelKey: "stats.range.thisYear" },
];

const ROLLING_PRESETS: PresetOption[] = [
  { id: "7d", labelKey: "stats.range.week" },
  { id: "30d", labelKey: "stats.range.month" },
  { id: "year", labelKey: "stats.range.year" },
];

const TITLE_KEYS: Record<RangePreset, string> = {
  today: "stats.range.titleToday",
  thisWeek: "stats.range.titleThisWeek",
  thisMonth: "stats.range.titleThisMonth",
  thisYear: "stats.range.titleThisYear",
  "7d": "stats.range.titleWeek",
  "30d": "stats.range.titleMonth",
  year: "stats.range.titleYear",
  all: "stats.range.titleAll",
  custom: "stats.range.titleCustom",
};

export function RangeStats({
  days,
  todayKey,
  locale,
  preset,
  range,
  onPresetChange,
  onCustomRange,
  games,
  hours,
  library,
  breakdownLoading,
  breakdownError,
}: {
  days: DayTotals;
  todayKey: string;
  locale: string;
  preset: RangePreset;
  range: DateRange;
  onPresetChange: (preset: Exclude<RangePreset, "custom">) => void;
  onCustomRange: (range: DateRange) => void;
  games: GameRow[];
  hours: number[];
  library: LibraryGame[];
  breakdownLoading: boolean;
  breakdownError: boolean;
}) {
  const t = useTranslation();
  const { menu, showMenu } = useContextMenu();
  const [metric, setMetric] = useState<"characters" | "time">("characters");
  const [pickerOpen, setPickerOpen] = useState(false);

  const summary = useMemo(() => summarizeRange(days, range), [days, range]);
  const granularity = granularityFor(range);
  const buckets = useMemo(() => bucketRange(days, range, granularity), [days, range, granularity]);
  const peak = peakHour(hours);
  const hasHours = hours.some((v) => v > 0);

  const lastPlayedByTitle = useMemo(() => {
    const map = new Map<string, number>();
    for (const game of library) {
      const last = typeof game.last_played === "number" ? game.last_played : 0;
      if (!last) continue;
      for (const name of libraryTitles(game)) map.set(name, Math.max(map.get(name) ?? 0, last));
    }
    return map;
  }, [library]);

  const title = preset === "custom"
    ? range.start === range.end
      ? formatDate(range.start, locale, true)
      : t(TITLE_KEYS.custom, { start: formatDate(range.start, locale, true), end: formatDate(range.end, locale, true) })
    : t(TITLE_KEYS[preset]);

  const perKey = granularity === "day" ? "stats.charts.perDay" : granularity === "week" ? "stats.charts.perWeek" : "stats.charts.perMonth";
  const bucketLabel = (start: string, end: string) => start === end
    ? formatDate(start, locale, true)
    : `${formatDate(start, locale)} – ${formatDate(end, locale, true)}`;
  const metricValues = buckets.map((b) => (metric === "characters" ? b.characters : b.seconds));
  const metricMax = Math.max(0, ...metricValues);
  const formatMetric = (value: number) => metric === "characters"
    ? t("stats.units.characters", { value: formatNumber(value, locale) })
    : formatDuration(value, t);
  const speeds = buckets.map((b) => (b.seconds > 0 ? speedPerHour(b.characters, b.seconds) : null));
  const edgeLabel = (key: string) => (key === todayKey ? t("stats.charts.today") : formatDate(key, locale, granularity !== "day"));
  const maxGameChars = Math.max(1, ...games.map((g) => g.characters));
  const empty = summary.daysRead === 0;

  return (
    <section className="stats-range" aria-label={title}>
      <header className="stats-range-header">
        <h2>{title}</h2>
        <div className="stats-range-controls">
          <div className="stats-range-select-wrap">
            <select
              className="stats-range-select"
              aria-label={t("stats.range.label")}
              value={preset}
              onChange={(event) => {
                const next = event.target.value as RangePreset;
                if (next === "custom") {
                  onCustomRange(range);
                  setPickerOpen(true);
                  return;
                }
                setPickerOpen(false);
                onPresetChange(next);
              }}
            >
              <optgroup label={t("stats.range.groupCalendar")}>
                {CALENDAR_PRESETS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t(item.labelKey)}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t("stats.range.groupRolling")}>
                {ROLLING_PRESETS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t(item.labelKey)}
                  </option>
                ))}
              </optgroup>
              <option value="all">{t("stats.range.all")}</option>
              <option value="custom">{t("stats.range.customOption")}</option>
            </select>
            <svg className="stats-range-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
              <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <button
            type="button"
            className={`stats-icon-button${preset === "custom" || pickerOpen ? " is-active" : ""}`}
            aria-label={t("stats.range.custom")}
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((v) => !v)}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      {pickerOpen && (
        <div className="stats-range-picker">
          <label>
            <span>{t("stats.range.from")}</span>
            <input
              type="date"
              value={range.start}
              max={todayKey}
              onChange={(event) => event.target.value && onCustomRange({ start: event.target.value, end: range.end })}
            />
          </label>
          <label>
            <span>{t("stats.range.to")}</span>
            <input
              type="date"
              value={range.end}
              max={todayKey}
              onChange={(event) => event.target.value && onCustomRange({ start: range.start, end: event.target.value })}
            />
          </label>
        </div>
      )}

      <div className="stats-summary">
        <div className="stats-summary-item">
          <span className="stats-summary-label">{t("stats.cards.characters")}</span>
          <strong>{formatNumber(summary.characters, locale)}</strong>
          <span className="stats-summary-sub">{t("stats.cards.perReadDay", { value: formatNumber(summary.charsPerReadDay, locale) })}</span>
        </div>
        <div className="stats-summary-item">
          <span className="stats-summary-label">{t("stats.cards.time")}</span>
          <strong>{formatDuration(summary.seconds, t)}</strong>
          <span className="stats-summary-sub">{t("stats.cards.perReadDay", { value: formatDuration(summary.secondsPerReadDay, t) })}</span>
        </div>
        <div className="stats-summary-item">
          <span className="stats-summary-label">{t("stats.cards.speed")}</span>
          <strong>{summary.speed > 0 ? t("stats.units.perHour", { value: formatNumber(summary.speed, locale) }) : "—"}</strong>
          <span className="stats-summary-sub">{t("stats.cards.speedSub")}</span>
        </div>
        <div className="stats-summary-item">
          <span className="stats-summary-label">{t("stats.cards.daysRead")}</span>
          <strong>{formatNumber(summary.daysRead, locale)}</strong>
          <span className="stats-summary-sub">{t("stats.cards.daysReadSub", { total: formatNumber(summary.totalDays, locale) })}</span>
        </div>
      </div>

      {empty ? (
        <p className="stats-empty-range">{t("stats.range.empty")}</p>
      ) : (
        <>
          {buckets.length > 1 && (
            <div className="stats-block">
              <div className="stats-block-header">
                <div className="stats-inline">
                  <div className="stats-segmented is-small" role="group" aria-label={t("stats.heatmap.metric")}>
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
                  <span className="stats-muted">{t(perKey)}</span>
                </div>
                <span className="stats-muted">
                  {t("stats.cards.perReadDay", {
                    value: metric === "characters"
                      ? formatNumber(summary.charsPerReadDay, locale)
                      : formatDuration(summary.secondsPerReadDay, t),
                  })}
                </span>
              </div>
              <BarChart
                values={metricValues}
                titles={buckets.map((b, i) => t("stats.charts.barTitle", { label: bucketLabel(b.start, b.end), value: formatMetric(metricValues[i]) }))}
                highlightLast={range.end === todayKey}
                ariaLabel={t(metric === "characters" ? "stats.metric.characters" : "stats.metric.time")}
                axis={{
                  top: metricMax > 0 ? (metric === "characters" ? formatCompact(metricMax, locale) : formatDuration(metricMax, t)) : undefined,
                  start: edgeLabel(buckets[0].start),
                  end: edgeLabel(buckets[buckets.length - 1].end),
                }}
              />
            </div>
          )}

          <div className="stats-split">
            <div className="stats-block">
              <div className="stats-block-header">
                <h3>{t("stats.charts.speed")}</h3>
                <span className="stats-muted">
                  {summary.speed > 0 ? t("stats.charts.speedOverall", { value: formatNumber(summary.speed, locale) }) : ""}
                </span>
              </div>
              {buckets.length > 1 ? (
                <LineChart
                  values={speeds}
                  titles={buckets.map((b, i) => t("stats.charts.barTitle", {
                    label: bucketLabel(b.start, b.end),
                    value: speeds[i] ? t("stats.units.perHour", { value: formatNumber(speeds[i]!, locale) }) : "—",
                  }))}
                  ariaLabel={t("stats.charts.speed")}
                  axis={{
                    top: formatCompact(Math.max(0, ...speeds.map((v) => v ?? 0)), locale),
                    start: edgeLabel(buckets[0].start),
                    end: edgeLabel(buckets[buckets.length - 1].end),
                  }}
                />
              ) : (
                <p className="stats-big-number">
                  {summary.speed > 0 ? t("stats.units.perHour", { value: formatNumber(summary.speed, locale) }) : "—"}
                </p>
              )}
            </div>
            <div className="stats-block">
              <div className="stats-block-header">
                <h3>{t("stats.charts.timeOfDay")}</h3>
                <span className="stats-muted">
                  {peak !== null ? t("stats.charts.mostlyAround", { hour: `${String(peak).padStart(2, "0")}:00` }) : ""}
                </span>
              </div>
              {hasHours ? (
                <BarChart
                  values={hours}
                  titles={hours.map((value, hour) => t("stats.charts.barTitle", {
                    label: `${String(hour).padStart(2, "0")}:00`,
                    value: t("stats.units.characters", { value: formatNumber(value, locale) }),
                  }))}
                  ariaLabel={t("stats.charts.timeOfDay")}
                  height={120}
                  axis={{ ticks: ["0", "6", "12", "18", "24"] }}
                />
              ) : (
                <p className="stats-muted stats-block-empty">
                  {breakdownLoading ? t("stats.loading") : breakdownError ? t("stats.range.breakdownError") : t("stats.charts.noHourly")}
                </p>
              )}
            </div>
          </div>

          <div className="stats-block">
            <div className="stats-block-header">
              <h3>{t("stats.games.title")}</h3>
              <span className="stats-muted">{t("stats.games.count", { count: formatNumber(games.length, locale) })}</span>
            </div>
            {games.length === 0 ? (
              <p className="stats-muted stats-block-empty">
                {breakdownLoading ? t("stats.loading") : breakdownError ? t("stats.range.breakdownError") : t("stats.games.empty")}
              </p>
            ) : (
              <div className="stats-table-wrap">
                {menu}
                <table className="stats-table" onContextMenu={event => {
                  if (!(event.target instanceof Element) || menuSelection(event.target)) return;
                  const table = event.currentTarget;
                  const row = event.target.closest("tbody tr") as HTMLTableRowElement | null;
                  const name = row?.cells[0].textContent?.trim();
                  const copyRows = (rows: HTMLTableRowElement[]) => window.clipboard.writeText(
                    rows.map(tr => Array.from(tr.cells, cell => cell.textContent?.trim()).join("\t")).join("\n"),
                  );
                  showMenu({ target: menuTarget(event, row ?? table), heading: name, groups: [[
                    !!name && { icon: "copy", label: t("app.context.copyGame"), run: () => window.clipboard.writeText(name) },
                    row && { icon: "stats", label: t("app.context.copyStats"), run: () => copyRows([table.rows[0], row]) },
                    { icon: "layout", label: t("app.context.copyTable"), run: () => copyRows(Array.from(table.rows)) },
                  ]] });
                }}>
                  <thead>
                    <tr>
                      <th scope="col">{t("stats.games.game")}</th>
                      <th scope="col">{t("stats.games.characters")}</th>
                      <th scope="col">{t("stats.games.time")}</th>
                      <th scope="col">{t("stats.games.speed")}</th>
                      <th scope="col">{t("stats.games.lastRead")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {games.slice(0, 25).map((game) => {
                      const last = game.lastPlayed ?? lastPlayedByTitle.get(game.title);
                      return (
                        <tr key={game.title}>
                          <th scope="row">
                            <span className="stats-table-title" title={game.title}>{game.title}</span>
                            <span className="stats-table-bar" aria-hidden="true">
                              <i style={{ width: `${(game.characters / maxGameChars) * 100}%` }} />
                            </span>
                          </th>
                          <td>{formatNumber(game.characters, locale)}</td>
                          <td>{formatDuration(game.hours * 3600, t)}</td>
                          <td>{game.speed > 0 ? t("stats.units.perHour", { value: formatNumber(game.speed, locale) }) : "—"}</td>
                          <td>{last ? formatDate(toDateKey(new Date(last * 1000)), locale) : "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
