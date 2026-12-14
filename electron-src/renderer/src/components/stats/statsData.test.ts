import { describe, expect, it } from "vitest";
import {
  addDays,
  bucketRange,
  buildHeatmap,
  computeStreaks,
  daysBetween,
  formatDuration,
  gameRowsFromDashboard,
  granularityFor,
  mergeSessionsIntoGames,
  mergeSessionsIntoHours,
  normalizeDailyTotals,
  resolveRange,
  summarizeRange,
  type DayTotals,
} from "./statsData";

function days(entries: Array<[string, number, number]>): DayTotals {
  return normalizeDailyTotals(entries.map(([date, characters, seconds]) => ({
    date,
    timestamp: 0,
    characters,
    reading_time_seconds: seconds,
  })));
}

const t = (key: string, vars?: Record<string, string | number>) =>
  `${key}:${Object.entries(vars ?? {}).map(([k, v]) => `${k}=${v}`).join(",")}`;

describe("stats data", () => {
  it("normalizes daily totals and ignores malformed rows", () => {
    const result = normalizeDailyTotals([
      { date: "2026-12-01", characters: 100, reading_time_seconds: 60 },
      { date: "2026-12-01", characters: 50, reading_time_seconds: 30 },
      { date: "nope", characters: 1 },
      null,
      { date: "2026-12-02", characters: -5, reading_time_seconds: "NaN" },
    ]);
    expect(result.get("2026-12-01")).toEqual({ date: "2026-12-01", characters: 150, seconds: 90 });
    expect(result.get("2026-12-02")).toEqual({ date: "2026-12-02", characters: 0, seconds: 0 });
    expect(result.size).toBe(2);
  });

  it("counts streaks through yesterday when today has no reading yet", () => {
    const data = days([
      ["2026-12-01", 10, 60],
      ["2026-12-02", 10, 60],
      ["2026-12-03", 10, 60],
      ["2026-12-08", 10, 60],
      ["2026-12-09", 10, 60],
      ["2026-12-10", 0, 0],
    ]);
    expect(computeStreaks(data, "2026-12-10")).toEqual({ current: 2, longest: 3, daysRead: 5 });
    expect(computeStreaks(data, "2026-12-11")).toEqual({ current: 0, longest: 3, daysRead: 5 });
  });

  it("resolves presets and orders custom ranges", () => {
    expect(resolveRange("thisWeek", "2026-12-12")).toEqual({ start: "2026-12-07", end: "2026-12-12" });
    expect(resolveRange("thisWeek", "2026-12-13")).toEqual({ start: "2026-12-07", end: "2026-12-13" });
    expect(resolveRange("thisWeek", "2026-12-14")).toEqual({ start: "2026-12-14", end: "2026-12-14" });
    expect(resolveRange("thisWeek", "2026-01-01")).toEqual({ start: "2025-12-29", end: "2026-01-01" });
    expect(resolveRange("thisMonth", "2026-12-12")).toEqual({ start: "2026-12-01", end: "2026-12-12" });
    expect(resolveRange("thisYear", "2026-12-12")).toEqual({ start: "2026-01-01", end: "2026-12-12" });
    expect(resolveRange("7d", "2026-12-12")).toEqual({ start: "2026-12-06", end: "2026-12-12" });
    expect(resolveRange("30d", "2026-12-12").start).toBe("2026-11-13");
    expect(resolveRange("all", "2026-12-12", { firstDate: "2025-08-07" })).toEqual({ start: "2025-08-07", end: "2026-12-12" });
    expect(resolveRange("custom", "2026-12-12", { custom: { start: "2026-12-05", end: "2026-12-01" } }))
      .toEqual({ start: "2026-12-01", end: "2026-12-05" });
  });

  it("summarizes a range with per-read-day averages", () => {
    const data = days([
      ["2026-11-30", 999, 999],
      ["2026-12-01", 1000, 1800],
      ["2026-12-03", 3000, 1800],
    ]);
    const summary = summarizeRange(data, { start: "2026-12-01", end: "2026-12-07" });
    expect(summary).toMatchObject({
      characters: 4000,
      seconds: 3600,
      daysRead: 2,
      totalDays: 7,
      speed: 4000,
      charsPerReadDay: 2000,
      secondsPerReadDay: 1800,
    });
  });

  it("buckets long ranges by week and month", () => {
    expect(granularityFor({ start: "2026-11-13", end: "2026-12-12" })).toBe("day");
    expect(granularityFor({ start: "2025-12-13", end: "2026-12-12" })).toBe("week");
    expect(granularityFor({ start: "2020-01-01", end: "2026-12-12" })).toBe("month");

    const data = days([["2026-12-07", 10, 60], ["2026-12-09", 5, 60], ["2026-12-14", 1, 1]]);
    const weeks = bucketRange(data, { start: "2026-12-08", end: "2026-12-15" }, "week");
    expect(weeks.map((b) => [b.key, b.start, b.end, b.characters])).toEqual([
      ["2026-12-07", "2026-12-08", "2026-12-13", 5],
      ["2026-12-14", "2026-12-14", "2026-12-15", 1],
    ]);
    const months = bucketRange(data, { start: "2026-11-20", end: "2026-12-31" }, "month");
    expect(months.map((b) => [b.key, b.characters])).toEqual([["2026-11-01", 0], ["2026-12-01", 16]]);
  });

  it("builds a Sunday-first heatmap covering the period", () => {
    const data = days([["2026-12-12", 100, 60], ["2026-12-11", 10, 60], ["2026-01-01", 5, 5]]);
    const past = buildHeatmap(data, { kind: "past" }, "characters", "2026-12-12");
    expect(past.weekCount).toBe(53);
    expect(past.weeks.every((week) => week.length === 7)).toBe(true);
    expect(past.weeks[0][0].date).toBe(addDays(past.weeks[0][0].date, 0));
    const lastWeek = past.weeks[past.weeks.length - 1];
    expect(lastWeek.find((c) => c.date === "2026-12-12")?.level).toBe(4);
    expect(past.daysRead).toBe(3);

    const year = buildHeatmap(data, { kind: "year", year: 2026 }, "time", "2026-12-12");
    const cells = year.weeks.flat();
    expect(cells.find((c) => c.date === "2025-12-31")?.inPeriod).toBe(false);
    expect(cells.find((c) => c.date === "2026-12-20")?.future).toBe(true);
    expect(year.months[0]).toEqual({ column: 0, month: 0, year: 2026 });
    expect(year.months).toHaveLength(12);
  });

  it("joins dashboard game series and today's live sessions", () => {
    const rows = gameRowsFromDashboard({
      totalCharsPerGame: { labels: ["EVE", "Muv-Luv"], totals: [1778, 316] },
      readingTimePerGame: { labels: ["EVE", "Muv-Luv"], totals: [0.5, 0.05] },
    });
    expect(rows.map((r) => [r.title, r.characters, r.speed])).toEqual([["EVE", 1778, 3556], ["Muv-Luv", 316, 6320]]);
    const merged = mergeSessionsIntoGames(rows, [
      { title: "Muv-Luv", startTime: 100, endTime: 200, characters: 2000, seconds: 1800 },
    ]);
    expect(merged[0]).toMatchObject({ title: "Muv-Luv", characters: 2316, lastPlayed: 200 });
  });

  it("spreads a session across the hours it spans", () => {
    const start = new Date(2026, 11, 12, 20, 30).getTime() / 1000;
    const end = new Date(2026, 11, 12, 21, 30).getTime() / 1000;
    const hours = mergeSessionsIntoHours(new Array(24).fill(0), [
      { title: "x", startTime: start, endTime: end, characters: 1000, seconds: 3600 },
    ]);
    expect(hours[20]).toBe(500);
    expect(hours[21]).toBe(500);
  });

  it("formats durations compactly", () => {
    expect(formatDuration(13 * 60, t)).toBe("stats.duration.minutes:m=13");
    expect(formatDuration(3600 * 2 + 300, t)).toBe("stats.duration.hoursMinutes:h=2,m=5");
    expect(formatDuration(3600 * 830 + 49 * 60, t)).toBe(`stats.duration.hours:h=${(830).toLocaleString()}`);
    expect(daysBetween("2026-03-01", "2026-03-31")).toBe(31);
  });
});
