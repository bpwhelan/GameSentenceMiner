/**
 * Pure helpers for the desktop Stats tab. Every date is a local calendar day
 * written as YYYY-MM-DD, matching the keys produced by the stats backend.
 */

export interface DayTotal {
  date: string;
  characters: number;
  seconds: number;
}

export type DayTotals = Map<string, DayTotal>;

export type RangePreset =
  | "today"
  | "thisWeek"
  | "thisMonth"
  | "thisYear"
  | "7d"
  | "30d"
  | "year"
  | "all"
  | "custom";

export interface DateRange {
  start: string;
  end: string;
}

export interface RangeSummary {
  characters: number;
  seconds: number;
  daysRead: number;
  totalDays: number;
  speed: number;
  charsPerReadDay: number;
  secondsPerReadDay: number;
}

export type Granularity = "day" | "week" | "month";

export interface Bucket {
  key: string;
  start: string;
  end: string;
  characters: number;
  seconds: number;
}

export interface HeatmapCell {
  date: string;
  characters: number;
  seconds: number;
  level: 0 | 1 | 2 | 3 | 4;
  /** False for padding days outside the displayed period. */
  inPeriod: boolean;
  future: boolean;
}

export interface HeatmapModel {
  weeks: HeatmapCell[][];
  /** Week column index where each month label starts. */
  months: Array<{ column: number; month: number; year: number }>;
  daysRead: number;
  weekCount: number;
}

export type HeatmapPeriod = { kind: "past" } | { kind: "year"; year: number };
export type HeatmapMetric = "characters" | "time";

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function toDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function parseDateKey(key: string): Date {
  const match = DATE_KEY.exec(key);
  if (!match) return new Date(Number.NaN);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function isDateKey(value: unknown): value is string {
  return typeof value === "string" && DATE_KEY.test(value) && !Number.isNaN(parseDateKey(value).getTime());
}

export function addDays(key: string, amount: number): string {
  const date = parseDateKey(key);
  date.setDate(date.getDate() + amount);
  return toDateKey(date);
}

/** Inclusive count of calendar days between two keys. */
export function daysBetween(start: string, end: string): number {
  const a = parseDateKey(start);
  const b = parseDateKey(end);
  // Round to absorb daylight-saving offsets between local midnights.
  return Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
}

function finiteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Accepts the `/api/stats/all-lines-data` payload. */
export function normalizeDailyTotals(raw: unknown): DayTotals {
  const days: DayTotals = new Map();
  if (!Array.isArray(raw)) return days;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (!isDateKey(record.date)) continue;
    const existing = days.get(record.date) ?? { date: record.date, characters: 0, seconds: 0 };
    existing.characters += finiteNumber(record.characters);
    existing.seconds += finiteNumber(record.reading_time_seconds);
    days.set(record.date, existing);
  }
  return days;
}

export function isReadingDay(day: DayTotal | undefined): boolean {
  return Boolean(day && (day.characters > 0 || day.seconds > 0));
}

export function firstReadingDate(days: DayTotals): string | null {
  let first: string | null = null;
  for (const day of days.values()) {
    if (isReadingDay(day) && (first === null || day.date < first)) first = day.date;
  }
  return first;
}

export interface Streaks {
  current: number;
  longest: number;
  daysRead: number;
}

/** A streak survives until the end of today, so an unread today keeps yesterday's streak. */
export function computeStreaks(days: DayTotals, today: string): Streaks {
  const readDates = [...days.values()].filter(isReadingDay).map((d) => d.date).sort();
  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const date of readDates) {
    if (date > today) break;
    run = previous !== null && addDays(previous, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = date;
  }
  let current = 0;
  let cursor = isReadingDay(days.get(today)) ? today : addDays(today, -1);
  while (isReadingDay(days.get(cursor))) {
    current += 1;
    cursor = addDays(cursor, -1);
  }
  return { current, longest, daysRead: readDates.filter((d) => d <= today).length };
}

export function resolveRange(
  preset: RangePreset,
  today: string,
  options: { custom?: DateRange | null; firstDate?: string | null } = {},
): DateRange {
  switch (preset) {
    case "today":
      return { start: today, end: today };
    case "thisWeek": {
      const offset = (parseDateKey(today).getDay() + 6) % 7;
      return { start: addDays(today, -offset), end: today };
    }
    case "thisMonth": {
      const date = parseDateKey(today);
      return { start: toDateKey(new Date(date.getFullYear(), date.getMonth(), 1)), end: today };
    }
    case "thisYear": {
      const date = parseDateKey(today);
      return { start: toDateKey(new Date(date.getFullYear(), 0, 1)), end: today };
    }
    case "7d":
      return { start: addDays(today, -6), end: today };
    case "30d":
      return { start: addDays(today, -29), end: today };
    case "year":
      return { start: addDays(today, -364), end: today };
    case "all": {
      const first = options.firstDate && options.firstDate <= today ? options.firstDate : today;
      return { start: first, end: today };
    }
    case "custom": {
      const custom = options.custom;
      if (!custom || !isDateKey(custom.start) || !isDateKey(custom.end)) {
        return { start: addDays(today, -29), end: today };
      }
      return custom.start <= custom.end ? { ...custom } : { start: custom.end, end: custom.start };
    }
  }
}

export function speedPerHour(characters: number, seconds: number): number {
  return seconds > 0 && characters > 0 ? Math.round(characters / (seconds / 3600)) : 0;
}

export function summarizeRange(days: DayTotals, range: DateRange): RangeSummary {
  let characters = 0;
  let seconds = 0;
  let daysRead = 0;
  for (const day of days.values()) {
    if (day.date < range.start || day.date > range.end) continue;
    characters += day.characters;
    seconds += day.seconds;
    if (isReadingDay(day)) daysRead += 1;
  }
  return {
    characters,
    seconds,
    daysRead,
    totalDays: Math.max(1, daysBetween(range.start, range.end)),
    speed: speedPerHour(characters, seconds),
    charsPerReadDay: daysRead > 0 ? Math.round(characters / daysRead) : 0,
    secondsPerReadDay: daysRead > 0 ? seconds / daysRead : 0,
  };
}

export function granularityFor(range: DateRange): Granularity {
  const span = daysBetween(range.start, range.end);
  if (span <= 92) return "day";
  if (span <= 731) return "week";
  return "month";
}

function bucketStart(key: string, granularity: Granularity): string {
  if (granularity === "day") return key;
  const date = parseDateKey(key);
  if (granularity === "month") return toDateKey(new Date(date.getFullYear(), date.getMonth(), 1));
  // Weeks start on Monday.
  const offset = (date.getDay() + 6) % 7;
  return addDays(key, -offset);
}

function bucketEnd(start: string, granularity: Granularity): string {
  if (granularity === "day") return start;
  if (granularity === "week") return addDays(start, 6);
  const date = parseDateKey(start);
  return toDateKey(new Date(date.getFullYear(), date.getMonth() + 1, 0));
}

export function bucketRange(
  days: DayTotals,
  range: DateRange,
  granularity: Granularity = granularityFor(range),
): Bucket[] {
  const buckets: Bucket[] = [];
  const index = new Map<string, Bucket>();
  let cursor = bucketStart(range.start, granularity);
  // Bound the loop so a malformed range can never hang the renderer.
  for (let guard = 0; cursor <= range.end && guard < 5000; guard += 1) {
    const end = bucketEnd(cursor, granularity);
    const bucket: Bucket = {
      key: cursor,
      start: cursor < range.start ? range.start : cursor,
      end: end > range.end ? range.end : end,
      characters: 0,
      seconds: 0,
    };
    buckets.push(bucket);
    index.set(cursor, bucket);
    cursor = addDays(end, 1);
  }
  for (const day of days.values()) {
    if (day.date < range.start || day.date > range.end) continue;
    const bucket = index.get(bucketStart(day.date, granularity));
    if (!bucket) continue;
    bucket.characters += day.characters;
    bucket.seconds += day.seconds;
  }
  return buckets;
}

function levelFor(value: number, thresholds: number[]): HeatmapCell["level"] {
  if (value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

/** Quartile thresholds of the non-zero values, so one marathon day doesn't flatten the rest. */
export function heatThresholds(values: number[]): number[] {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return [0, 0, 0];
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return [at(0.25), at(0.5), at(0.75)];
}

export function availableHeatmapYears(days: DayTotals, today: string): number[] {
  const years = new Set<number>([parseDateKey(today).getFullYear()]);
  for (const day of days.values()) {
    if (isReadingDay(day)) years.add(Number(day.date.slice(0, 4)));
  }
  return [...years].sort((a, b) => b - a);
}

export function buildHeatmap(
  days: DayTotals,
  period: HeatmapPeriod,
  metric: HeatmapMetric,
  today: string,
): HeatmapModel {
  let periodStart: string;
  let periodEnd: string;
  if (period.kind === "year") {
    periodStart = `${period.year}-01-01`;
    periodEnd = `${period.year}-12-31`;
  } else {
    periodEnd = today;
    // 53 columns ending with the current week, like GitHub's contribution graph.
    const endOfWeek = addDays(today, 6 - parseDateKey(today).getDay());
    periodStart = addDays(endOfWeek, -(53 * 7) + 1);
  }
  // Columns are Sunday-first weeks.
  const gridStart = addDays(periodStart, -parseDateKey(periodStart).getDay());
  const gridEnd = addDays(periodEnd, 6 - parseDateKey(periodEnd).getDay());
  const valueOf = (day: DayTotal | undefined) =>
    day ? (metric === "time" ? day.seconds : day.characters) : 0;

  const values: number[] = [];
  for (const day of days.values()) {
    if (day.date >= periodStart && day.date <= periodEnd) values.push(valueOf(day));
  }
  const thresholds = heatThresholds(values);

  const weeks: HeatmapCell[][] = [];
  const months: HeatmapModel["months"] = [];
  let daysRead = 0;
  let cursor = gridStart;
  for (let guard = 0; cursor <= gridEnd && guard < 60; guard += 1) {
    const week: HeatmapCell[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const day = days.get(cursor);
      const inPeriod = cursor >= periodStart && cursor <= periodEnd;
      const value = inPeriod ? valueOf(day) : 0;
      if (inPeriod && isReadingDay(day)) daysRead += 1;
      week.push({
        date: cursor,
        characters: day?.characters ?? 0,
        seconds: day?.seconds ?? 0,
        level: inPeriod ? levelFor(value, thresholds) : 0,
        inPeriod,
        future: cursor > today,
      });
      if (inPeriod && cursor.endsWith("-01")) {
        const date = parseDateKey(cursor);
        months.push({ column: weeks.length, month: date.getMonth(), year: date.getFullYear() });
      }
      cursor = addDays(cursor, 1);
    }
    weeks.push(week);
  }
  return { weeks, months, daysRead, weekCount: weeks.length };
}

export interface GameRow {
  title: string;
  characters: number;
  hours: number;
  speed: number;
  lastPlayed?: number;
}

interface Series {
  labels?: unknown;
  totals?: unknown;
}

function seriesMap(series: Series | undefined): Map<string, number> {
  const map = new Map<string, number>();
  if (!series || !Array.isArray(series.labels) || !Array.isArray(series.totals)) return map;
  series.labels.forEach((label, i) => {
    if (typeof label !== "string") return;
    map.set(label, (map.get(label) ?? 0) + finiteNumber((series.totals as unknown[])[i]));
  });
  return map;
}

/** Joins the per-game series from `/api/stats` into table rows. */
export function gameRowsFromDashboard(dashboard: unknown): GameRow[] {
  if (!dashboard || typeof dashboard !== "object") return [];
  const data = dashboard as Record<string, Series | undefined>;
  const chars = seriesMap(data.totalCharsPerGame);
  const hours = seriesMap(data.readingTimePerGame);
  const titles = new Set([...chars.keys(), ...hours.keys()]);
  return [...titles]
    .map((title) => {
      const c = chars.get(title) ?? 0;
      const h = hours.get(title) ?? 0;
      return { title, characters: c, hours: h, speed: speedPerHour(c, h * 3600) };
    })
    .filter((row) => row.characters > 0 || row.hours > 0)
    .sort((a, b) => b.characters - a.characters || b.hours - a.hours);
}

export function hourlyFromDashboard(dashboard: unknown): number[] {
  const raw = (dashboard as { hourlyActivityData?: unknown } | null)?.hourlyActivityData;
  const hours = Array.from({ length: 24 }, (_, i) => (Array.isArray(raw) ? finiteNumber(raw[i]) : 0));
  return hours;
}

export function peakHour(hours: number[]): number | null {
  let best = -1;
  let bestValue = 0;
  hours.forEach((value, hour) => {
    if (value > bestValue) {
      bestValue = value;
      best = hour;
    }
  });
  return best >= 0 ? best : null;
}

export interface SessionSample {
  title: string;
  startTime: number;
  endTime: number;
  characters: number;
  seconds: number;
}

/**
 * Report rollups cover finished days only, so today's live sessions are added
 * on top when the selected range includes today.
 */
export function mergeSessionsIntoGames(rows: GameRow[], sessions: SessionSample[]): GameRow[] {
  const merged = new Map(rows.map((row) => [row.title, { ...row }]));
  for (const session of sessions) {
    const row = merged.get(session.title) ?? { title: session.title, characters: 0, hours: 0, speed: 0 };
    row.characters += session.characters;
    row.hours += session.seconds / 3600;
    row.lastPlayed = Math.max(row.lastPlayed ?? 0, session.endTime);
    merged.set(session.title, row);
  }
  return [...merged.values()]
    .map((row) => ({ ...row, speed: speedPerHour(row.characters, row.hours * 3600) }))
    .filter((row) => row.characters > 0 || row.hours > 0)
    .sort((a, b) => b.characters - a.characters || b.hours - a.hours);
}

/** Spreads each session's characters over the local hours it spans. */
export function mergeSessionsIntoHours(hours: number[], sessions: SessionSample[]): number[] {
  const result = hours.slice(0, 24);
  while (result.length < 24) result.push(0);
  for (const session of sessions) {
    if (session.characters <= 0 || !Number.isFinite(session.startTime)) continue;
    const start = session.startTime * 1000;
    const end = Math.max(start, (Number.isFinite(session.endTime) ? session.endTime : session.startTime) * 1000);
    const span = end - start;
    if (span <= 0) {
      result[new Date(start).getHours()] += session.characters;
      continue;
    }
    let cursor = start;
    while (cursor < end) {
      const date = new Date(cursor);
      const nextHour = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + 1).getTime();
      const sliceEnd = Math.min(end, nextHour);
      result[date.getHours()] += session.characters * ((sliceEnd - cursor) / span);
      cursor = sliceEnd;
    }
  }
  return result.map((value) => Math.round(value));
}

/** Local-day bounds in Unix seconds for `/api/stats?start=&end=`. */
export function rangeToTimestamps(range: DateRange): { start: number; end: number } {
  const start = parseDateKey(range.start);
  const end = parseDateKey(range.end);
  end.setHours(23, 59, 59, 999);
  return { start: start.getTime() / 1000, end: end.getTime() / 1000 };
}

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function formatDuration(seconds: number, t: Translate): string {
  const totalMinutes = Math.round(Math.max(0, seconds) / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return t("stats.duration.minutes", { m: minutes });
  if (hours >= 100 || minutes === 0) return t("stats.duration.hours", { h: hours.toLocaleString() });
  return t("stats.duration.hoursMinutes", { h: hours, m: minutes });
}

export function formatNumber(value: number, locale?: string): string {
  return Math.round(value).toLocaleString(locale);
}

export function formatCompact(value: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
  } catch {
    return formatNumber(value, locale);
  }
}

export function formatDate(key: string, locale?: string, withYear = false): string {
  const date = parseDateKey(key);
  if (Number.isNaN(date.getTime())) return key;
  return date.toLocaleDateString(locale, withYear
    ? { year: "numeric", month: "short", day: "numeric" }
    : { month: "short", day: "numeric" });
}

export function monthLabel(month: number, locale?: string): string {
  return new Date(2000, month, 1).toLocaleDateString(locale, { month: "short" });
}

export function weekdayLabel(weekday: number, locale?: string): string {
  // 2000-01-02 was a Sunday.
  return new Date(2000, 0, 2 + weekday).toLocaleDateString(locale, { weekday: "short" });
}
